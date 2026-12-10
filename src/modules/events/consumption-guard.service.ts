import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { describeError } from '../../common/utils/sanitize.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import type { ConsumerPauseReason } from '../../infrastructure/metrics/metrics.service';
import { RabbitMQService } from '../../infrastructure/rabbitmq/rabbitmq.service';

/** Как часто проверять зависимость, пока consumers на паузе. */
interface ProbePolicy {
  /** Задержка перед первой проверкой; дальше удваивается до maxDelayMs. */
  baseDelayMs: number;
  maxDelayMs: number;
  /** Сколько ждать ответа одной проверки. */
  timeoutMs: number;
}

/** PostgreSQL обычно возвращается быстро (перезапуск, failover): проверяем часто. */
export const DATABASE_PROBE: ProbePolicy = {
  baseDelayMs: 1_000,
  maxDelayMs: 5_000,
  timeoutMs: 3_000,
};
export const PUBLISHER_PROBE: ProbePolicy = {
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  timeoutMs: 3_000,
};
/**
 * Пауза, которая началась вскоре после снятия предыдущей паузы с той же причиной, начинается
 * с более длинной задержки: проверка проходит, а обработка снова падает — без этого
 * consumers включались бы и выключались с минимальным интервалом.
 */
export const FLAPPING_WINDOW_MS = 60_000;
/** Как часто напоминать в логе, что consumers всё ещё на паузе. */
const STILL_PAUSED_LOG_INTERVAL_MS = 60_000;

const AVAILABLE_AGAIN: Record<ConsumerPauseReason, string> = {
  database: 'Database is available again',
  publisher: 'RabbitMQ publishing is available again',
};

interface PauseState {
  /** Проверка идёт. Флаг меняется синхронно с решением о выходе из цикла: см. probe(). */
  probing: boolean;
  /** Когда последний раз была снята пауза с этой причиной. */
  clearedAt?: number;
  /** Сколько пауз подряд началось в пределах FLAPPING_WINDOW_MS после предыдущей. */
  flaps: number;
}

/**
 * Пауза consumers на время недоступности PostgreSQL или публикации в RabbitMQ (DEC-037).
 *
 * Недоступная зависимость — не свойство события: тратить на неё попытки retry нельзя, иначе
 * события уходят в DLQ из-за сбоя инфраструктуры. Вместо этого consumers отписываются от очередей
 * (basic.cancel), сообщение возвращается в очередь без расхода попытки, а сервис проверяет
 * зависимость с нарастающей задержкой и подписывается снова, когда проверка проходит.
 */
@Injectable()
export class ConsumptionGuard implements OnModuleDestroy {
  private readonly states: Record<ConsumerPauseReason, PauseState> = {
    database: { probing: false, flaps: 0 },
    publisher: { probing: false, flaps: 0 },
  };
  /** Отмена ожиданий между проверками: при остановке приложения цикл завершается сразу. */
  private readonly sleeping = new Set<() => void>();
  private stopping = false;

  constructor(
    private readonly rabbitmq: RabbitMQService,
    private readonly prisma: PrismaService,
    @InjectPinoLogger(ConsumptionGuard.name) private readonly logger: PinoLogger,
  ) {}

  /** PostgreSQL недоступен: пауза, пока SELECT 1 через пул обработки событий не пройдёт. */
  async pauseUntilDatabaseAvailable(): Promise<void> {
    await this.pause('database', DATABASE_PROBE, () => this.checkDatabase());
  }

  /** Публикация в RabbitMQ не удалась: пауза, пока брокер снова не принимает публикации. */
  async pauseUntilPublisherRecovers(): Promise<void> {
    await this.pause('publisher', PUBLISHER_PROBE, () =>
      this.rabbitmq.checkPublisher(PUBLISHER_PROBE.timeoutMs),
    );
  }

  onModuleDestroy(): void {
    this.stopping = true;
    for (const cancel of this.sleeping) {
      cancel();
    }
    this.sleeping.clear();
  }

  private async pause(
    reason: ConsumerPauseReason,
    policy: ProbePolicy,
    check: () => Promise<unknown>,
  ): Promise<void> {
    // Причина паузы добавляется синхронно, до первого await, и в том же синхронном участке
    // решается, нужна ли новая проверка. Цикл проверки решает, выходить ли, тоже синхронно:
    // пауза, запрошенная во время снятия предыдущей, не останется без проверки.
    const pausing = this.rabbitmq.pauseConsuming(reason);
    this.startProbe(reason, policy, check);
    await pausing;
  }

  private startProbe(
    reason: ConsumerPauseReason,
    policy: ProbePolicy,
    check: () => Promise<unknown>,
  ): void {
    const state = this.states[reason];
    if (state.probing || this.stopping) {
      return;
    }
    const now = Date.now();
    const flapping = state.clearedAt !== undefined && now - state.clearedAt < FLAPPING_WINDOW_MS;
    state.flaps = flapping ? state.flaps + 1 : 0;
    state.probing = true;
    void this.probe(reason, policy, check, state, now);
  }

  private async probe(
    reason: ConsumerPauseReason,
    policy: ProbePolicy,
    check: () => Promise<unknown>,
    state: PauseState,
    pausedAt: number,
  ): Promise<void> {
    let attempt = state.flaps;
    let lastReportAt = pausedAt;
    let failed = false;
    try {
      while (!this.stopping) {
        const waited = await this.sleep(probeDelayMs(policy, attempt));
        if (!waited) {
          return;
        }
        attempt += 1;
        try {
          await withTimeout(check(), policy.timeoutMs);
        } catch (error) {
          const now = Date.now();
          if (now - lastReportAt >= STILL_PAUSED_LOG_INTERVAL_MS) {
            lastReportAt = now;
            this.logger.warn(
              { reason, pausedForMs: now - pausedAt, ...describeError(error) },
              'Consumers are still paused',
            );
          } else {
            this.logger.debug({ reason, ...describeError(error) }, 'Dependency check failed');
          }
          continue;
        }

        this.logger.info({ reason, pausedForMs: Date.now() - pausedAt }, AVAILABLE_AGAIN[reason]);
        state.clearedAt = Date.now();
        await this.rabbitmq.resumeConsuming(reason);
        if (!this.rabbitmq.pausedFor().includes(reason)) {
          state.probing = false;
          return;
        }
        // Пока consumers подписывались, обработка снова упала с той же причиной: проверяем дальше.
      }
    } catch (error) {
      // Сюда попадают только ошибки программы: возобновление подписки само обрабатывает сбои.
      failed = true;
      this.logger.error({ reason, ...describeError(error) }, 'Dependency check loop failed');
    } finally {
      state.probing = false;
    }
    // Пауза не должна остаться без проверки: цикл запускается заново (первая проверка — после задержки).
    if (failed && !this.stopping && this.rabbitmq.pausedFor().includes(reason)) {
      this.startProbe(reason, policy, check);
    }
  }

  private async checkDatabase(): Promise<void> {
    // Пул обработки событий: именно его соединения нужны consumers.
    await this.prisma.$queryRaw`SELECT 1`;
  }

  /** false — ожидание прервано остановкой приложения. */
  private sleep(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.stopping) {
        resolve(false);
        return;
      }
      const cancel = (): void => {
        clearTimeout(timer);
        this.sleeping.delete(cancel);
        resolve(false);
      };
      const timer = setTimeout(() => {
        this.sleeping.delete(cancel);
        resolve(true);
      }, ms);
      // Таймер проверки не держит процесс: остановку определяют сервер и соединения.
      timer.unref();
      this.sleeping.add(cancel);
    });
  }
}

/** Задержка перед проверкой номер attempt (с нуля): base × 2^attempt, не больше maxDelayMs. */
export function probeDelayMs(policy: ProbePolicy, attempt: number): number {
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.min(attempt, 30));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Dependency check timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
