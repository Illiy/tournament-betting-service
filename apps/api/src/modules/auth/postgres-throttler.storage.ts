import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { describeError } from '../../common/utils/sanitize.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';

/** Результат increment в формате @nestjs/throttler: сроки — секунды до конца окна и блокировки. */
export interface ThrottlerCounter {
  totalHits: number;
  timeToExpire: number;
  isBlocked: boolean;
  timeToBlockExpire: number;
}

interface CounterRow {
  hits: number;
  time_to_expire: number;
  is_blocked: boolean;
  time_to_block_expire: number;
}

/** Не чаще одного раза в минуту на процесс: удаление строк, срок которых прошёл. */
const SWEEP_INTERVAL_MS = 60_000;
/** Строк за один DELETE и DELETE за одну очистку: очистка не держит соединение долго. */
const SWEEP_BATCH = 1_000;
const SWEEP_MAX_BATCHES = 20;

/**
 * Общее хранилище счётчиков rate limit в PostgreSQL (§23.11): у всех экземпляров API один
 * лимит на клиента, а не свой у каждого процесса.
 *
 * Алгоритм — фиксированное окно со временной блокировкой, как у Redis-хранилищ @nestjs/throttler:
 * первый запрос открывает окно на `ttl`; запрос, после которого запросов в окне больше `limit`,
 * включает блокировку на `blockDuration`; пока она действует, запросы отклоняются и не
 * считаются; после неё — новое окно.
 *
 * Атомарность — один INSERT ... ON CONFLICT DO UPDATE: параллельные запросы с одним ключом
 * выполняются по очереди на блокировке строки, и каждый видит результат предыдущего, поэтому
 * лимит не превышается. Время — NOW() базы: одни часы у всех экземпляров. Строка не нужна после
 * `expires_at` (конец окна или блокировки, что позже); такие строки удаляются пачками при
 * записи, не чаще раза в минуту на процесс, — таблица не растёт без ограничения.
 */
@Injectable()
export class PostgresThrottlerStorage implements ThrottlerStorage, OnApplicationShutdown {
  private lastSweepAt = 0;
  private sweeping: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @InjectPinoLogger(PostgresThrottlerStorage.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * Учитывает запрос с ключом `key` (хеш маршрута и клиента) для лимита `throttlerName`.
   * ttl и blockDuration — миллисекунды (так их передаёт ThrottlerGuard).
   */
  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerCounter> {
    const ttlMs = Math.max(1, Math.trunc(ttl));
    const blockMs = Math.max(1, Math.trunc(blockDuration));
    const rows = await this.prisma.api.$queryRaw<CounterRow[]>`
      INSERT INTO rate_limit_counters AS c
        (key, throttler, hits, window_expires_at, blocked_until, expires_at)
      SELECT
        ${key}, ${throttlerName}, 1, fresh.window_expires_at, fresh.blocked_until,
        GREATEST(fresh.window_expires_at, fresh.blocked_until)
      FROM (
        SELECT
          NOW() + ${ttlMs}::int * interval '1 millisecond' AS window_expires_at,
          CASE
            WHEN 1 > ${limit}::int THEN NOW() + ${blockMs}::int * interval '1 millisecond'
          END AS blocked_until
      ) AS fresh
      ON CONFLICT (key, throttler) DO UPDATE
      SET (hits, window_expires_at, blocked_until, expires_at) = (
        SELECT
          next.hits, next.window_expires_at, next.blocked_until,
          GREATEST(next.window_expires_at, next.blocked_until)
        FROM (
          SELECT
            step.hits,
            step.window_expires_at,
            CASE
              WHEN step.blocked THEN c.blocked_until
              WHEN step.hits > ${limit}::int
                THEN NOW() + ${blockMs}::int * interval '1 millisecond'
            END AS blocked_until
          FROM (
            SELECT
              COALESCE(c.blocked_until > NOW(), false) AS blocked,
              CASE
                WHEN c.blocked_until > NOW() THEN c.hits
                WHEN c.blocked_until IS NOT NULL OR c.window_expires_at <= NOW() THEN 1
                ELSE c.hits + 1
              END AS hits,
              CASE
                WHEN c.blocked_until > NOW() THEN c.window_expires_at
                WHEN c.blocked_until IS NOT NULL OR c.window_expires_at <= NOW()
                  THEN NOW() + ${ttlMs}::int * interval '1 millisecond'
                ELSE c.window_expires_at
              END AS window_expires_at
          ) AS step
        ) AS next
      )
      RETURNING
        hits,
        CEIL(EXTRACT(EPOCH FROM (window_expires_at - NOW())))::int AS time_to_expire,
        COALESCE(blocked_until > NOW(), false) AS is_blocked,
        COALESCE(CEIL(EXTRACT(EPOCH FROM (blocked_until - NOW())))::int, 0)
          AS time_to_block_expire
    `;
    const row = rows[0];
    if (!row) {
      throw new Error('INSERT INTO rate_limit_counters returned no row');
    }
    this.sweepIfDue();
    return {
      totalHits: row.hits,
      timeToExpire: row.time_to_expire,
      isBlocked: row.is_blocked,
      timeToBlockExpire: row.is_blocked ? row.time_to_block_expire : 0,
    };
  }

  /** Удаляет строки с прошедшим expires_at; возвращает их число. Вызывается и из тестов. */
  async sweepExpired(): Promise<number> {
    let deleted = 0;
    for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch += 1) {
      // expires_at проверяется и во внешнем WHERE: строку, которую параллельный запрос успел
      // продлить, PostgreSQL перепроверит по новой версии и не удалит.
      const count = await this.prisma.api.$executeRaw`
        DELETE FROM rate_limit_counters
        WHERE expires_at < NOW()
          AND (key, throttler) IN (
            SELECT key, throttler FROM rate_limit_counters
            WHERE expires_at < NOW()
            LIMIT ${SWEEP_BATCH}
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

  /** Фоновая очистка: не задерживает запрос, ошибка только логируется. */
  private sweepIfDue(): void {
    const now = Date.now();
    if (this.sweeping || now - this.lastSweepAt < SWEEP_INTERVAL_MS) {
      return;
    }
    this.lastSweepAt = now;
    this.sweeping = this.sweepExpired()
      .then(() => undefined)
      .catch((error: unknown) => {
        this.logger.warn(
          { ...describeError(error) },
          'Failed to delete expired rate limit counters',
        );
      })
      .finally(() => {
        this.sweeping = null;
      });
  }
}
