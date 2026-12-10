import { createHash } from 'node:crypto';

import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { describeError } from '../../common/utils/sanitize.util';
import { appConfig } from '../../config/configuration';
import { PrismaService } from '../../infrastructure/database/prisma.service';

/** Не чаще одного раза в минуту на процесс: удаление строк, срок которых прошёл. */
const SWEEP_INTERVAL_MS = 60_000;
const SWEEP_BATCH = 1_000;
const SWEEP_MAX_BATCHES = 20;

/**
 * Временная блокировка входа после серии неудачных попыток (§23.11) — по паре «email + IP
 * клиента», а не по одному email: иначе любой, кто знает чужой email, пятью неверными паролями
 * со своего адреса закрывал бы вход владельцу. Перебор пароля одного email с многих адресов
 * ограничен на каждом адресе этой блокировкой и rate limit входа (AUTH_RATE_LIMIT_*); общего
 * для email порога нет — он вернул бы ту же возможность заблокировать владельца (DEC-071).
 * IP — тот же, что видят rate limit и сессии: адрес соединения или, при TRUST_PROXY, клиента
 * за доверенным прокси.
 *
 * Счётчики — в PostgreSQL (login_attempts): общие для всех экземпляров API, переживают
 * рестарт. Окно и блокировка длятся AUTH_LOGIN_LOCKOUT_SECONDS: AUTH_LOGIN_MAX_FAILURES неудач
 * в окне включают блокировку; пока она действует, неудачи не считаются; после неё — новое окно.
 * Успешный вход обнуляет счётчик своей пары. Время — NOW() базы: одни часы у всех экземпляров.
 *
 * Обновление — один атомарный INSERT ... ON CONFLICT DO UPDATE: параллельные неудачи одной пары
 * выполняются по очереди на блокировке строки и не теряются. Ключ — SHA-256 пары: ни адреса,
 * ни IP в таблице не хранятся. Строки с прошедшим expires_at удаляются пачками при записи,
 * не чаще раза в минуту на процесс.
 */
@Injectable()
export class LoginAttemptsService implements OnApplicationShutdown {
  private lastSweepAt = 0;
  private sweeping: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(LoginAttemptsService.name) private readonly logger: PinoLogger,
  ) {}

  /** Сколько секунд осталось до снятия блокировки пары; 0 — вход разрешён. */
  async lockedForSeconds(email: string, clientIp: string | null): Promise<number> {
    const rows = await this.prisma.api.$queryRaw<Array<{ seconds: number }>>`
      SELECT CEIL(EXTRACT(EPOCH FROM (locked_until - NOW())))::int AS seconds
      FROM login_attempts
      WHERE attempt_key = ${loginAttemptKeyOf(email, clientIp)} AND locked_until > NOW()
    `;
    return Math.max(0, rows[0]?.seconds ?? 0);
  }

  /**
   * Учитывает неудачу; true — эта неудача включила блокировку (её срок отсчитан от NOW() этой
   * транзакции, а не прежней).
   */
  async recordFailure(email: string, clientIp: string | null): Promise<boolean> {
    const maxFailures = this.config.auth.loginMaxFailures;
    const lockoutSeconds = this.config.auth.loginLockoutSeconds;
    const rows = await this.prisma.api.$queryRaw<Array<{ locked_now: boolean }>>`
      INSERT INTO login_attempts AS a
        (attempt_key, failures, window_started_at, locked_until, expires_at)
      SELECT
        ${loginAttemptKeyOf(email, clientIp)}, 1, NOW(), fresh.locked_until,
        GREATEST(NOW() + ${lockoutSeconds}::int * interval '1 second', fresh.locked_until)
      FROM (
        SELECT
          CASE
            WHEN 1 >= ${maxFailures}::int THEN NOW() + ${lockoutSeconds}::int * interval '1 second'
          END AS locked_until
      ) AS fresh
      ON CONFLICT (attempt_key) DO UPDATE
      SET (failures, window_started_at, locked_until, expires_at) = (
        SELECT
          next.failures, next.window_started_at, next.locked_until,
          GREATEST(
            next.window_started_at + ${lockoutSeconds}::int * interval '1 second',
            next.locked_until
          )
        FROM (
          SELECT
            step.failures,
            step.window_started_at,
            CASE
              WHEN step.locked THEN a.locked_until
              WHEN step.failures >= ${maxFailures}::int
                THEN NOW() + ${lockoutSeconds}::int * interval '1 second'
            END AS locked_until
          FROM (
            SELECT
              COALESCE(a.locked_until > NOW(), false) AS locked,
              CASE
                WHEN a.locked_until > NOW() THEN a.failures
                WHEN a.locked_until IS NOT NULL
                  OR a.window_started_at + ${lockoutSeconds}::int * interval '1 second' <= NOW()
                  THEN 1
                ELSE a.failures + 1
              END AS failures,
              CASE
                WHEN a.locked_until > NOW() THEN a.window_started_at
                WHEN a.locked_until IS NOT NULL
                  OR a.window_started_at + ${lockoutSeconds}::int * interval '1 second' <= NOW()
                  THEN NOW()
                ELSE a.window_started_at
              END AS window_started_at
          ) AS step
        ) AS next
      )
      RETURNING
        COALESCE(locked_until = NOW() + ${lockoutSeconds}::int * interval '1 second', false)
          AS locked_now
    `;
    this.sweepIfDue();
    return rows[0]?.locked_now ?? false;
  }

  /** Успешный вход обнуляет счётчик своей пары; блокировки других адресов остаются. */
  async reset(email: string, clientIp: string | null): Promise<void> {
    await this.prisma.api.$executeRaw`
      DELETE FROM login_attempts WHERE attempt_key = ${loginAttemptKeyOf(email, clientIp)}
    `;
  }

  /** Удаляет строки с прошедшим expires_at; возвращает их число. Вызывается и из тестов. */
  async sweepExpired(): Promise<number> {
    let deleted = 0;
    for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch += 1) {
      // expires_at и во внешнем WHERE: продлённую параллельно строку PostgreSQL не удалит.
      const count = await this.prisma.api.$executeRaw`
        DELETE FROM login_attempts
        WHERE expires_at < NOW()
          AND attempt_key IN (
            SELECT attempt_key FROM login_attempts WHERE expires_at < NOW() LIMIT ${SWEEP_BATCH}
          )
      `;
      deleted += count;
      if (count < SWEEP_BATCH) {
        break;
      }
    }
    return deleted;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.sweeping;
  }

  /** Фоновая очистка: не задерживает вход, ошибка только логируется. */
  private sweepIfDue(): void {
    const now = Date.now();
    if (this.sweeping || now - this.lastSweepAt < SWEEP_INTERVAL_MS) {
      return;
    }
    this.lastSweepAt = now;
    this.sweeping = this.sweepExpired()
      .then(() => undefined)
      .catch((error: unknown) => {
        this.logger.warn({ ...describeError(error) }, 'Failed to delete expired login attempts');
      })
      .finally(() => {
        this.sweeping = null;
      });
  }
}

/**
 * Ключ строки: SHA-256 строки «нормализованный email, перевод строки, IP клиента» (hex,
 * 64 символа); без IP — пустая строка после перевода строки. В IP перевода строки не бывает,
 * поэтому строка однозначно делится на пару по последнему переводу строки (email при входе
 * формат не проверяет и может его содержать): разные пары не дают одну строку.
 */
export const loginAttemptKeyOf = (email: string, clientIp: string | null): string =>
  createHash('sha256')
    .update(`${email}\n${clientIp ?? ''}`)
    .digest('hex');
