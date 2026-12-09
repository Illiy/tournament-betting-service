import type { OnApplicationBootstrap } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { ConsumeMessage } from 'amqplib';
import { plainToInstance, type ClassConstructor } from 'class-transformer';
import { validateSync, type ValidationError } from 'class-validator';
import type { PinoLogger } from 'nestjs-pino';

import type { appConfig } from '../../../config/configuration';
import { ErrorCode } from '../../../common/exceptions/error-codes';
import {
  type ErrorCategory,
  EventProcessingError,
  InvalidEventError,
} from '../../../common/exceptions/event-processing.exceptions';
import { isAnyUuid } from '../../../common/decorators/validation.decorators';
import { describeError } from '../../../common/utils/sanitize.util';
import { classifyDatabaseError } from '../../../infrastructure/database/database-errors';
import type {
  MetricsService,
  ProcessingOutcome,
} from '../../../infrastructure/metrics/metrics.service';
import { HEADERS } from '../../../infrastructure/rabbitmq/rabbitmq.constants';
import type {
  MessageControls,
  RabbitMQService,
} from '../../../infrastructure/rabbitmq/rabbitmq.service';
import type { BetEvent } from '../interfaces/bet-event.interface';
import type { BetEventHandler } from '../interfaces/event-handler.interface';

interface FailureClassification {
  errorCode: ErrorCode;
  category: ErrorCategory;
}

/**
 * Общий конвейер consumer'а (§8.3, §21.10):
 *
 * 1. получить сообщение и разобрать JSON;
 * 2. проверить структуру и семантику события;
 * 3. передать событие бизнес-обработчику (транзакция PostgreSQL);
 * 4. после успешного COMMIT — ACK; дубликат — ACK без бизнес-эффекта;
 * 5. временная ошибка — ограниченный retry; постоянная или конфликт — reject в DLQ.
 *
 * Бизнес-правил здесь нет: они в обработчиках и BetsService.
 */
export abstract class BetEventConsumer<TEvent extends BetEvent> implements OnApplicationBootstrap {
  protected abstract readonly queue: string;
  protected abstract readonly eventType: TEvent['eventType'];
  protected abstract readonly dto: ClassConstructor<TEvent>;
  protected abstract readonly successMessage: string;

  protected constructor(
    private readonly rabbitmq: RabbitMQService,
    private readonly metrics: MetricsService,
    private readonly config: ConfigType<typeof appConfig>,
    protected readonly logger: PinoLogger,
    private readonly handler: BetEventHandler<TEvent>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.rabbitmq.consume(this.queue, (message, controls) =>
      this.onMessage(message, controls),
    );
  }

  /** Дополнительная семантическая проверка события конкретного типа. */
  protected validateSemantics(_event: TEvent): void {}

  private async onMessage(message: ConsumeMessage, controls: MessageControls): Promise<void> {
    const startedAt = process.hrtime.bigint();
    const retryAttempt = readRetryAttempt(message);
    const amqpCorrelationId = amqpCorrelationIdOf(message);
    this.metrics.betEventsReceived.inc({ event_type: this.eventType });

    await this.logger.runInContext(
      async () => {
        let outcome: ProcessingOutcome = 'dead_lettered';
        try {
          const payload = decode(message);
          // Идентификаторы попадают в контекст лога до проверки события: так в логе
          // видно, какое именно событие отклонено (§22.2). Только корректные UUID —
          // остальные значения payload в лог не пишутся.
          const ids = identifiersOf(payload);
          this.logger.assign({
            ...ids,
            ...(amqpCorrelationId || !ids.eventId ? {} : { correlationId: ids.eventId }),
          });

          const event = this.validate(payload);
          const result = await this.handler.handle(event);
          controls.ack();
          outcome = result.outcome;

          if (result.outcome === 'duplicate') {
            this.metrics.betEventsDuplicate.inc({ event_type: this.eventType });
            this.logger.info('Duplicate event ignored');
          } else {
            this.metrics.betEventsProcessed.inc({ event_type: this.eventType });
            this.logger.info({ durationMs: elapsedMs(startedAt) }, this.successMessage);
          }
        } catch (error) {
          outcome = await this.onFailure(message, controls, error, retryAttempt, startedAt);
        } finally {
          this.metrics.betEventProcessingDuration.observe(
            { event_type: this.eventType, outcome },
            elapsedMs(startedAt) / 1000,
          );
        }
      },
      {
        bindings: {
          eventType: this.eventType,
          ...(amqpCorrelationId ? { correlationId: amqpCorrelationId } : {}),
          ...traceBindings(message),
          retryAttempt,
          redelivered: message.fields.redelivered,
        },
      },
    );
  }

  private async onFailure(
    message: ConsumeMessage,
    controls: MessageControls,
    error: unknown,
    retryAttempt: number,
    startedAt: bigint,
  ): Promise<ProcessingOutcome> {
    const { errorCode, category } = classifyFailure(error);
    const details = error instanceof EventProcessingError ? withoutBoundFields(error.details) : {};
    const durationMs = elapsedMs(startedAt);
    this.metrics.betEventsFailed.inc({ event_type: this.eventType, error_code: errorCode });

    const maxRetries = this.config.rabbitmq.maxRetries;
    if (category === 'retryable' && retryAttempt < maxRetries) {
      const nextAttempt = retryAttempt + 1;
      const retryDelayMs = this.config.rabbitmq.retryDelayMs;
      try {
        await this.rabbitmq.publishRetry(message, {
          attempt: nextAttempt,
          delayMs: retryDelayMs,
          errorCode,
        });
      } catch (publishError) {
        // Без подтверждённой копии в retry-очереди ACK отправлять нельзя.
        this.logger.error(
          { errorCode, durationMs, ...describeError(publishError) },
          'Failed to schedule retry, returning message to the queue',
        );
        controls.requeue();
        return 'requeued';
      }
      controls.ack();
      this.metrics.betEventRetries.inc({ event_type: this.eventType, error_code: errorCode });

      const fields = {
        errorCode,
        nextRetryAttempt: nextAttempt,
        retryDelayMs,
        durationMs,
        ...details,
        ...describeError(error),
      };
      if (errorCode === ErrorCode.BET_NOT_FOUND) {
        this.logger.warn(fields, 'Bet event scheduled for retry');
      } else {
        this.logger.error({ ...fields, action: 'retry' }, 'Failed to process bet event');
      }
      return 'retry';
    }

    controls.reject();
    this.metrics.betEventDeadLettered.inc({ event_type: this.eventType, error_code: errorCode });

    const fields = {
      errorCode,
      action: 'dead_letter',
      reason: category === 'retryable' ? 'retries_exhausted' : category,
      durationMs,
      ...details,
      ...describeError(error),
    };
    if (category === 'conflict') {
      this.logger.warn(fields, 'Bet state conflict, event sent to DLQ');
    } else {
      this.logger.error(fields, 'Failed to process bet event');
    }
    return 'dead_lettered';
  }

  /** Тип события, структура и семантика (§5.3). */
  private validate(payload: Record<string, unknown>): TEvent {
    const eventType = payload.eventType;
    if (eventType !== this.eventType) {
      throw new InvalidEventError(
        ErrorCode.EVENT_TYPE_MISMATCH,
        `Queue ${this.queue} accepts only ${this.eventType}`,
        {
          receivedEventType:
            typeof eventType === 'string' ? eventType.slice(0, 50) : typeof eventType,
        },
      );
    }

    const event = plainToInstance(this.dto, payload);
    const errors = validateSync(event, { whitelist: true, forbidUnknownValues: true });
    if (errors.length > 0) {
      throw new InvalidEventError(ErrorCode.VALIDATION_FAILED, 'Event failed validation', {
        violations: summarize(errors),
      });
    }

    this.validateSemantics(event);
    return event;
  }
}

/** Тело сообщения — JSON-объект; иначе сообщение некорректно (§8.4). */
function decode(message: ConsumeMessage): Record<string, unknown> {
  let payload: unknown;
  try {
    payload = JSON.parse(message.content.toString('utf8'));
  } catch {
    throw new InvalidEventError(ErrorCode.MALFORMED_MESSAGE, 'Message body is not valid JSON');
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new InvalidEventError(ErrorCode.MALFORMED_MESSAGE, 'Message body must be a JSON object');
  }
  return payload as Record<string, unknown>;
}

type EventIdentifiers = Partial<Record<'eventId' | 'betId' | 'playerId', string>>;

/** eventId, betId и playerId из payload — только если это корректные UUID. */
function identifiersOf(payload: Record<string, unknown>): EventIdentifiers {
  const ids: EventIdentifiers = {};
  for (const field of ['eventId', 'betId', 'playerId'] as const) {
    const value = payload[field];
    if (isAnyUuid(value)) {
      ids[field] = value;
    }
  }
  return ids;
}

/** Классификация ошибки для политики ACK/retry/DLQ (§8.4). */
export function classifyFailure(error: unknown): FailureClassification {
  if (error instanceof EventProcessingError) {
    return { errorCode: error.code, category: error.category };
  }
  switch (classifyDatabaseError(error)) {
    case 'transaction-conflict':
      // TransactionRunner уже повторил транзакцию ограниченное число раз.
      return { errorCode: ErrorCode.DATABASE_TRANSACTION_FAILED, category: 'retryable' };
    case 'unavailable':
      return { errorCode: ErrorCode.DATABASE_UNAVAILABLE, category: 'retryable' };
    case 'constraint':
      return { errorCode: ErrorCode.DATABASE_CONSTRAINT_VIOLATION, category: 'permanent' };
    default:
      return { errorCode: ErrorCode.UNEXPECTED_ERROR, category: 'retryable' };
  }
}

/** Имена полей и нарушенных правил — без значений из payload. */
function summarize(errors: ValidationError[], prefix = ''): string[] {
  return errors.flatMap((error) => {
    const path = `${prefix}${error.property}`;
    const own = Object.keys(error.constraints ?? {}).map((rule) => `${path}:${rule}`);
    return [...own, ...summarize(error.children ?? [], `${path}.`)];
  });
}

function readRetryAttempt(message: ConsumeMessage): number {
  const value: unknown = message.properties.headers?.[HEADERS.retryAttempt];
  const attempt = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(attempt) && attempt > 0 ? attempt : 0;
}

/** trace-id из W3C traceparent (§22.8): связывает логи consumer'а с публикацией. */
function traceBindings(message: ConsumeMessage): { traceId?: string } {
  const header: unknown = message.properties.headers?.[HEADERS.traceparent];
  const match =
    typeof header === 'string'
      ? /^[\da-f]{2}-([\da-f]{32})-[\da-f]{16}-[\da-f]{2}$/.exec(header)
      : null;
  return match?.[1] ? { traceId: match[1] } : {};
}

function elapsedMs(startedAt: bigint): number {
  return Number(process.hrtime.bigint() - startedAt) / 1e6;
}

/** Correlation ID из свойств AMQP (correlationId, иначе messageId), если продюсер его передал. */
function amqpCorrelationIdOf(message: ConsumeMessage): string | undefined {
  const properties = message.properties as { correlationId?: unknown; messageId?: unknown };
  for (const value of [properties.correlationId, properties.messageId]) {
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/** Поля, которые уже есть в контексте лога сообщения: не дублируем их из деталей ошибки. */
const BOUND_LOG_FIELDS: ReadonlySet<string> = new Set([
  'eventId',
  'eventType',
  'betId',
  'playerId',
]);

function withoutBoundFields(details: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(details).filter(([key]) => !BOUND_LOG_FIELDS.has(key)));
}
