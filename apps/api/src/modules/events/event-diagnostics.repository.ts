import { Injectable, type BeforeApplicationShutdown } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { isAnyUuid } from '../../common/decorators/validation.decorators';
import { describeError } from '../../common/utils/sanitize.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';

/**
 * Стадии жизненного цикла события (§24.5, §29.2): публикация и обработка различаются —
 * подтверждение брокера не означает, что событие обработано.
 */
export const DIAGNOSTIC_STAGES = [
  'PUBLISH_ACCEPTED',
  'PUBLISH_FAILED',
  'UNROUTABLE',
  'PROCESSING_SUCCEEDED',
  'PROCESSING_FAILED',
  'DUPLICATE',
  'RETRY_SCHEDULED',
  'DEAD_LETTERED',
] as const;
export type DiagnosticStage = (typeof DIAGNOSTIC_STAGES)[number];

/** Одна запись диагностики. Значения из payload — только корректные UUID и ограниченные строки. */
export interface DiagnosticRecord {
  stage: DiagnosticStage;
  eventId?: unknown;
  eventType?: string;
  betId?: unknown;
  playerId?: unknown;
  correlationId?: string;
  routingKey?: string;
  queue?: string;
  attempt?: number;
  redelivered?: boolean;
  errorCode?: string;
  message?: string;
}

/** Сколько ждать незавершённые записи при остановке: диагностика не задерживает shutdown. */
const FLUSH_TIMEOUT_MS = 2_000;

/**
 * Диагностика событий в event_diagnostics — best effort (§24.5): запись идёт вне бизнес-
 * транзакции, после ACK/NACK, и её сбой никогда не влияет на обработку — только лог.
 * Источник истины по очкам — score_ledger и player_scores, не эта таблица.
 */
@Injectable()
export class EventDiagnosticsRepository implements BeforeApplicationShutdown {
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    @InjectPinoLogger(EventDiagnosticsRepository.name) private readonly logger: PinoLogger,
  ) {}

  /** Записывает диагностику в фоне; ошибки не выбрасываются. */
  record(entry: DiagnosticRecord): void {
    const task = this.insert(entry)
      .catch((error: unknown) =>
        this.logger.warn(
          { stage: entry.stage, ...describeError(error) },
          'Failed to record event diagnostics',
        ),
      )
      .finally(() => this.pending.delete(task));
    this.pending.add(task);
  }

  /** Ждёт записи, начатые до этого момента (тесты, остановка процесса). */
  async flush(timeoutMs = FLUSH_TIMEOUT_MS): Promise<void> {
    if (this.pending.size === 0) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([Promise.allSettled([...this.pending]), timeout]).finally(() =>
      clearTimeout(timer),
    );
  }

  /** Пулы PostgreSQL закрываются на onApplicationShutdown: незавершённые записи — раньше. */
  async beforeApplicationShutdown(): Promise<void> {
    await this.flush();
  }

  /** Удаляет записи старше срока хранения (§24.5); возвращает число удалённых строк. */
  async purgeOlderThan(hours: number): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM event_diagnostics
      WHERE created_at < NOW() - make_interval(hours => ${hours}::integer)
    `;
  }

  private async insert(entry: DiagnosticRecord): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO event_diagnostics (
        event_id, event_type, bet_id, player_id, correlation_id, stage,
        routing_key, queue, attempt, redelivered, error_code, message
      )
      VALUES (
        ${uuidOrNull(entry.eventId)}::uuid,
        ${limited(entry.eventType, 50)},
        ${uuidOrNull(entry.betId)}::uuid,
        ${uuidOrNull(entry.playerId)}::uuid,
        ${limited(entry.correlationId, 128)},
        ${entry.stage},
        ${limited(entry.routingKey, 64)},
        ${limited(entry.queue, 64)},
        ${entry.attempt ?? null}::integer,
        ${entry.redelivered ?? null}::boolean,
        ${limited(entry.errorCode, 64)},
        ${limited(entry.message, 500)}
      )
    `;
  }
}

function uuidOrNull(value: unknown): string | null {
  return isAnyUuid(value) ? value.toLowerCase() : null;
}

function limited(value: string | undefined, maxLength: number): string | null {
  return value === undefined || value.length === 0 ? null : value.slice(0, maxLength);
}
