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
import { HEADERS, RETRY_QUEUE_BY_QUEUE } from '../../../infrastructure/rabbitmq/rabbitmq.constants';
import type {
  MessageControls,
  RabbitMQService,
} from '../../../infrastructure/rabbitmq/rabbitmq.service';
import type { ConsumptionGuard } from '../consumption-guard.service';
import { eventTimeViolations } from '../event-time';
import {
  type BetEvent,
  ENVELOPE_FIELDS,
  LIFECYCLE_EVENT_VERSION,
} from '../interfaces/bet-event.interface';
import type { BetEventHandler, HandlerResult } from '../interfaces/event-handler.interface';

interface FailureClassification {
  errorCode: ErrorCode;
  category: ErrorCategory;
}

/**
 * Формат события (DEC-016): расширенный (§5.1–5.2) или исходный из задания — без eventId,
 * eventType, eventVersion и occurredAt.
 */
export type EventContract = 'extended' | 'original';

/** Метаданные, которые consumer дописывает событию исходного формата. */
interface OriginalEnvelope {
  eventId: string;
  eventType: BetEvent['eventType'];
  eventVersion: number;
  occurredAt: string;
}

/** Самый поздний AMQP timestamp, который даёт корректную строку ISO 8601: 9999-12-31T23:59:59Z. */
const MAX_AMQP_TIMESTAMP_SECONDS = 253_402_300_799;

/**
 * Общий конвейер consumer'а (§8.3, §21.10):
 *
 * 1. получить сообщение и разобрать JSON;
 * 2. определить формат события и проверить структуру и семантику;
 * 3. передать событие бизнес-обработчику (транзакция PostgreSQL);
 * 4. после успешного COMMIT — ACK; дубликат — ACK без бизнес-эффекта;
 * 5. временная ошибка — ограниченный retry; постоянная или конфликт — reject в DLQ;
 * 6. PostgreSQL или публикация недоступны — пауза consumers, сообщение возвращается
 *    в очередь без расхода попытки (DEC-037).
 *
 * Бизнес-правил здесь нет: они в обработчиках и BetsService.
 */
export abstract class BetEventConsumer<TEvent extends BetEvent> implements OnApplicationBootstrap {
  protected abstract readonly queue: string;
  /** Routing key очереди типа события: по нему публикуется копия для retry (DEC-038). */
  protected abstract readonly routingKey: string;
  protected abstract readonly eventType: TEvent['eventType'];
  protected abstract readonly dto: ClassConstructor<TEvent>;
  protected abstract readonly successMessage: string;

  protected constructor(
    private readonly rabbitmq: RabbitMQService,
    private readonly metrics: MetricsService,
    private readonly config: ConfigType<typeof appConfig>,
    protected readonly logger: PinoLogger,
    private readonly handler: BetEventHandler<TEvent>,
    private readonly guard: ConsumptionGuard,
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
    const receivedAtMs = Date.now();
    const headerAttempt = readRetryAttemptHeader(message);
    const retryAttempt = cameFromRetryQueue(message, RETRY_QUEUE_BY_QUEUE[this.queue])
      ? headerAttempt
      : 0;
    const amqpCorrelationId = amqpCorrelationIdOf(message);
    this.metrics.betEventsReceived.inc({ event_type: this.eventType });

    await this.logger.runInContext(
      async () => {
        if (headerAttempt > retryAttempt) {
          // Номер попытки ставит только сам сервис при публикации копии для retry. У сообщения,
          // которое не возвращалось из retry-очереди, заголовок выставил producer: ему не верим,
          // иначе x-retry-attempt: 5 отправил бы событие в DLQ при первой временной ошибке.
          this.logger.warn(
            { retryAttemptHeader: headerAttempt },
            'Ignored x-retry-attempt of a message that did not come from the retry queue',
          );
        }
        let outcome: ProcessingOutcome = 'dead_lettered';
        try {
          let result: HandlerResult;
          try {
            const event = this.validate(decode(message), message, amqpCorrelationId, receivedAtMs);
            result = await this.handler.handle(event);
          } catch (error) {
            outcome = await this.onFailure(message, controls, error, retryAttempt, startedAt);
            return;
          }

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
          // Сбой самой обработки ошибки: сообщение не должно остаться без решения.
          outcome = this.deadLetterUnexpected(controls, error, startedAt);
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

    if (errorCode === ErrorCode.DATABASE_UNAVAILABLE) {
      // Недоступность PostgreSQL — не свойство события: попытка не расходуется, событие ждёт
      // в очереди, пока consumers на паузе (DEC-037).
      await this.guard.pauseUntilDatabaseAvailable();
      controls.requeue();
      this.logger.warn(
        { errorCode, action: 'requeue', durationMs, ...describeError(error) },
        'Database unavailable, event returned to the queue',
      );
      return 'requeued';
    }

    const maxRetries = this.config.rabbitmq.maxRetries;
    if (category === 'retryable' && retryAttempt < maxRetries) {
      const nextAttempt = retryAttempt + 1;
      const retryDelayMs = this.config.rabbitmq.retryDelayMs;
      try {
        await this.rabbitmq.publishRetry(message, {
          routingKey: this.routingKey,
          attempt: nextAttempt,
          delayMs: retryDelayMs,
          errorCode,
        });
      } catch (publishError) {
        // Без подтверждённой копии в retry-очереди ACK отправлять нельзя. Сообщение
        // возвращается в очередь, consumers ждут, пока публикация снова заработает.
        await this.guard.pauseUntilPublisherRecovers();
        controls.requeue();
        this.logger.error(
          { errorCode, action: 'requeue', durationMs, ...describeError(publishError) },
          'Failed to schedule retry, event returned to the queue',
        );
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

  /** Обработка ошибки сама завершилась ошибкой: сообщение уходит в DLQ и учитывается в метриках. */
  private deadLetterUnexpected(
    controls: MessageControls,
    error: unknown,
    startedAt: bigint,
  ): ProcessingOutcome {
    controls.reject();
    this.metrics.betEventDeadLettered.inc({
      event_type: this.eventType,
      error_code: ErrorCode.UNEXPECTED_ERROR,
    });
    this.logger.error(
      {
        errorCode: ErrorCode.UNEXPECTED_ERROR,
        action: 'dead_letter',
        reason: 'failure_handling_failed',
        durationMs: elapsedMs(startedAt),
        ...describeError(error),
      },
      'Failed to handle a bet event failure, event sent to DLQ',
    );
    return 'dead_lettered';
  }

  /** Формат, тип события, структура, время и семантика (§5.1–5.3, DEC-016, DEC-023). */
  private validate(
    payload: Record<string, unknown>,
    message: ConsumeMessage,
    amqpCorrelationId: string | undefined,
    receivedAtMs: number,
  ): TEvent {
    // Идентификаторы попадают в контекст лога до проверки события: так в логе видно,
    // какое именно событие отклонено (§22.2). Только корректные UUID — остальные
    // значения payload в лог не пишутся.
    const ids = identifiersOf(payload);
    const contract = contractOf(payload);
    this.logger.assign({ ...ids, contract });

    const envelope = contract === 'original' ? this.originalEnvelope(message) : undefined;
    const eventId = envelope?.eventId ?? ids.eventId;
    this.logger.assign({
      ...(envelope ? { eventId: envelope.eventId } : {}),
      ...(amqpCorrelationId || !eventId ? {} : { correlationId: eventId }),
    });

    const eventType = payload.eventType;
    if (contract === 'extended' && eventType !== undefined && eventType !== this.eventType) {
      throw new InvalidEventError(
        ErrorCode.EVENT_TYPE_MISMATCH,
        `Queue ${this.queue} accepts only ${this.eventType}`,
        {
          receivedEventType:
            typeof eventType === 'string' ? eventType.slice(0, 50) : typeof eventType,
        },
      );
    }

    const event = plainToInstance(this.dto, { ...payload, ...envelope });
    const errors = validateSync(event, { whitelist: true, forbidUnknownValues: true });
    if (errors.length > 0) {
      throw new InvalidEventError(ErrorCode.VALIDATION_FAILED, 'Event failed validation', {
        violations: summarize(errors),
      });
    }

    const timeViolations = eventTimeViolations(event, receivedAtMs);
    if (timeViolations.length > 0) {
      throw new InvalidEventError(ErrorCode.VALIDATION_FAILED, 'Event failed validation', {
        violations: timeViolations,
      });
    }

    this.validateSemantics(event);
    return event;
  }

  /**
   * Метаданные события в исходном формате задания (§5.1, DEC-016). eventId — AMQP messageId:
   * betId не может быть идентификатором события, у одной ставки их несколько. Тип — по очереди,
   * версия — место события в жизненном цикле ставки, occurredAt — AMQP timestamp или время
   * получения.
   */
  private originalEnvelope(message: ConsumeMessage): OriginalEnvelope {
    const messageId: unknown = (message.properties as { messageId?: unknown }).messageId;
    if (!isAnyUuid(messageId)) {
      throw new InvalidEventError(
        ErrorCode.VALIDATION_FAILED,
        'Event without eventId must have a UUID messageId in the AMQP properties',
        { violations: ['messageId:isUuid'] },
      );
    }
    return {
      eventId: messageId.toLowerCase(),
      eventType: this.eventType,
      eventVersion: LIFECYCLE_EVENT_VERSION[this.eventType],
      occurredAt: occurredAtOf(message),
    };
  }
}

/** Расширенный формат — если в payload есть хотя бы одно поле расширения; иначе исходный. */
export function contractOf(payload: Record<string, unknown>): EventContract {
  return ENVELOPE_FIELDS.some((field) => payload[field] !== undefined) ? 'extended' : 'original';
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

/** eventId, betId и playerId из payload — только корректные UUID, в нижнем регистре. */
function identifiersOf(payload: Record<string, unknown>): EventIdentifiers {
  const ids: EventIdentifiers = {};
  for (const field of ['eventId', 'betId', 'playerId'] as const) {
    const value = payload[field];
    if (isAnyUuid(value)) {
      ids[field] = value.toLowerCase();
    }
  }
  return ids;
}

/** Время события исходного формата: AMQP timestamp (секунды Unix), иначе время получения. */
function occurredAtOf(message: ConsumeMessage): string {
  const timestamp: unknown = (message.properties as { timestamp?: unknown }).timestamp;
  if (
    typeof timestamp === 'number' &&
    Number.isSafeInteger(timestamp) &&
    timestamp > 0 &&
    timestamp <= MAX_AMQP_TIMESTAMP_SECONDS
  ) {
    return new Date(timestamp * 1000).toISOString();
  }
  return new Date().toISOString();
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
      // Попытка не расходуется: consumers встают на паузу до восстановления (DEC-037).
      return { errorCode: ErrorCode.DATABASE_UNAVAILABLE, category: 'retryable' };
    case 'timeout':
      // lock_timeout или statement_timeout: ограниченный retry (DEC-036).
      return { errorCode: ErrorCode.DATABASE_TIMEOUT, category: 'retryable' };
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

/** Значение заголовка x-retry-attempt: целое больше нуля, иначе 0. */
function readRetryAttemptHeader(message: ConsumeMessage): number {
  const value: unknown = message.properties.headers?.[HEADERS.retryAttempt];
  const attempt = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(attempt) && attempt > 0 ? attempt : 0;
}

/**
 * Сообщение вернулось из retry-очереди своего типа: брокер записал в x-death, что оно истекло
 * (TTL) именно там. Только у таких сообщений x-retry-attempt выставил сам сервис.
 */
function cameFromRetryQueue(message: ConsumeMessage, retryQueue: string | undefined): boolean {
  const deaths: unknown = message.properties.headers?.['x-death'];
  if (retryQueue === undefined || !Array.isArray(deaths)) {
    return false;
  }
  return deaths.some((death: unknown) => {
    if (typeof death !== 'object' || death === null) {
      return false;
    }
    const { queue, reason } = death as { queue?: unknown; reason?: unknown };
    return queue === retryQueue && reason === 'expired';
  });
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
