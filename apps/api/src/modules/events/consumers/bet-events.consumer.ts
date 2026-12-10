import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { ConsumeMessage } from 'amqplib';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { appConfig } from '../../../config/configuration';
import { isAnyUuid } from '../../../common/decorators/validation.decorators';
import { ErrorCode } from '../../../common/exceptions/error-codes';
import {
  categoryLabel,
  type ErrorCategory,
  EventProcessingError,
} from '../../../common/exceptions/event-processing.exceptions';
import { describeError } from '../../../common/utils/sanitize.util';
import { classifyDatabaseError } from '../../../infrastructure/database/database-errors';
import {
  type EventTypeLabel,
  MetricsService,
  type ProcessingOutcome,
  UNKNOWN_EVENT_TYPE,
} from '../../../infrastructure/metrics/metrics.service';
import {
  BET_EVENTS_QUEUE,
  HEADERS,
  isEventRoutingKey,
  retryQueueNames,
} from '../../../infrastructure/rabbitmq/rabbitmq.constants';
import {
  type MessageControls,
  RabbitMQService,
} from '../../../infrastructure/rabbitmq/rabbitmq.service';
import { ConsumptionGuard } from '../consumption-guard.service';
import {
  type DiagnosticRecord,
  type DiagnosticStage,
  EventDiagnosticsRepository,
} from '../event-diagnostics.repository';
import { BetRollbackHandler } from '../handlers/bet-rollback.handler';
import { BetSettledHandler } from '../handlers/bet-settled.handler';
import type { BetEvent, BetEventType } from '../interfaces/bet-event.interface';
import type { HandlerResult } from '../interfaces/event-handler.interface';
import { contractOf, decodePayload, EventParser } from '../validation/event-parser';

interface FailureClassification {
  errorCode: ErrorCode;
  category: ErrorCategory;
}

/** Транспортные данные доставки (§29.1, §29.3). */
export interface Delivery {
  /** Routing key события: исходный ключ retry-копии или ключ, с которым сообщение доставлено. */
  routingKey: string;
  /** Тип события по доверенному routing key; undefined — ключ не является типом события. */
  eventType: BetEventType | undefined;
  /** Номер повторной попытки: 0 — первая доставка, 1 — первый повтор и т. д. */
  attempt: number;
  /** x-retry-attempt сообщения, которое не возвращалось из retry-очереди: значению не верим. */
  ignoredAttempt: number | undefined;
}

/** Состояние обработки одного сообщения: идентификаторы для логов, диагностики и DLQ. */
interface MessageState {
  delivery: Delivery;
  /** Тип события: по routing key, после разбора — из события. */
  eventType: BetEventType | undefined;
  /** Значение label event_type в метриках: одно на всё сообщение. */
  label: EventTypeLabel;
  eventId?: string;
  betId?: string;
  playerId?: string;
  correlationId?: string;
  redelivered: boolean;
  startedAt: bigint;
}

const SUCCESS_MESSAGES: Record<BetEventType, string> = {
  'bet.settled': 'Bet settlement processed',
  'bet.rollback': 'Bet rollback processed',
};

/**
 * Ожидаемые причины повтора: событие пришло раньше предыдущей версии ставки (§27.4–27.5).
 * Это не сбой сервиса — в лог уровнем warn, а не error.
 */
const ORDERING_WAITS: ReadonlySet<ErrorCode> = new Set([
  ErrorCode.BET_NOT_FOUND,
  ErrorCode.BET_VERSION_GAP,
]);

/**
 * Единственный consumer очереди `bet.events.queue` (§29.1): события обоих типов идут через
 * одну очередь с single active consumer и prefetch из конфигурации (по умолчанию 1), поэтому
 * события одной ставки обрабатываются по очереди, а их порядок проверяет betVersion (§27.5).
 *
 * Конвейер (§8.3, §21.10):
 * 1. тип события — по доверенному routing key (у retry-копии — x-original-routing-key, если
 *    x-death подтверждает возврат из нашей retry-очереди);
 * 2. разбор JSON, формат, версия схемы, структура, время, валюта и scale сумм;
 * 3. бизнес-обработчик типа события (транзакция PostgreSQL);
 * 4. после COMMIT — ACK; дубликат — ACK без бизнес-эффекта;
 * 5. временная ошибка — копия в retry-очередь задержки (5 с → 30 с → 2 мин по конфигурации),
 *    затем DLQ; постоянная ошибка и бизнес-конфликт — сразу DLQ: явная публикация в bet.dlx
 *    с метаданными отказа, при её сбое — reject без requeue (fallback через DLX очереди);
 * 6. PostgreSQL или публикация недоступны — пауза consumers, сообщение возвращается
 *    в очередь без расхода попытки (DEC-037).
 *
 * Диагностика (event_diagnostics) пишется после решения по сообщению и вне транзакции:
 * её сбой не влияет на обработку.
 */
@Injectable()
export class BetEventsConsumer implements OnApplicationBootstrap {
  private readonly parser: EventParser;
  private readonly retryDelaysMs: readonly number[];
  private readonly retryQueues: ReadonlySet<string>;

  constructor(
    private readonly rabbitmq: RabbitMQService,
    private readonly metrics: MetricsService,
    @Inject(appConfig.KEY) config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(BetEventsConsumer.name) private readonly logger: PinoLogger,
    private readonly settledHandler: BetSettledHandler,
    private readonly rollbackHandler: BetRollbackHandler,
    private readonly guard: ConsumptionGuard,
    private readonly diagnostics: EventDiagnosticsRepository,
  ) {
    this.parser = new EventParser(config.currencyScales);
    this.retryDelaysMs = config.rabbitmq.retryDelaysMs;
    this.retryQueues = new Set(retryQueueNames(config.rabbitmq.retryDelaysMs));
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.rabbitmq.consume(BET_EVENTS_QUEUE, (message, controls) =>
      this.onMessage(message, controls),
    );
  }

  private async onMessage(message: ConsumeMessage, controls: MessageControls): Promise<void> {
    const startedAt = process.hrtime.bigint();
    const receivedAtMs = Date.now();
    const delivery = deliveryOf(message, this.retryQueues, this.retryDelaysMs.length);
    const state: MessageState = {
      delivery,
      eventType: delivery.eventType,
      label: delivery.eventType ?? UNKNOWN_EVENT_TYPE,
      correlationId: amqpCorrelationIdOf(message),
      redelivered: message.fields.redelivered,
      startedAt,
    };
    this.metrics.betEventsReceived.inc({ event_type: state.label });

    await this.logger.runInContext(
      async () => {
        if (delivery.ignoredAttempt !== undefined) {
          // Номер попытки ставит только сам сервис при публикации копии для retry. У сообщения,
          // которое не возвращалось из retry-очереди, заголовок выставил producer: ему не верим,
          // иначе x-retry-attempt: 5 отправил бы событие в DLQ при первой временной ошибке.
          this.logger.warn(
            { retryAttemptHeader: delivery.ignoredAttempt },
            'Ignored x-retry-attempt of a message that did not come from a retry queue',
          );
        }
        let outcome: ProcessingOutcome = 'dead_lettered';
        try {
          let event: BetEvent;
          let result: HandlerResult;
          try {
            event = this.parse(message, state, receivedAtMs);
            result = await this.dispatch(event);
          } catch (error) {
            outcome = await this.onFailure(message, controls, error, state);
            return;
          }

          controls.ack();
          outcome = result.outcome;
          if (result.outcome === 'duplicate') {
            this.metrics.betEventsDuplicate.inc({ event_type: state.label });
            this.logger.info('Duplicate event ignored');
            this.record(state, 'DUPLICATE');
          } else {
            this.metrics.betEventsProcessed.inc({ event_type: state.label });
            this.logger.info(
              { durationMs: elapsedMs(startedAt) },
              SUCCESS_MESSAGES[event.eventType],
            );
            this.record(state, 'PROCESSING_SUCCEEDED');
          }
        } catch (error) {
          // Сбой самой обработки ошибки: сообщение не должно остаться без решения.
          outcome = this.deadLetterUnexpected(controls, error, state);
        } finally {
          this.metrics.betEventProcessingDuration.observe(
            { event_type: state.label, outcome },
            elapsedMs(startedAt) / 1000,
          );
        }
      },
      {
        bindings: {
          eventType: state.label,
          routingKey: delivery.routingKey,
          ...(state.correlationId ? { correlationId: state.correlationId } : {}),
          ...traceBindings(message),
          retryAttempt: delivery.attempt,
          redelivered: state.redelivered,
        },
      },
    );
  }

  /** Разбор и проверка события (§5, §26); идентификаторы — в контекст лога до проверки. */
  private parse(message: ConsumeMessage, state: MessageState, receivedAtMs: number): BetEvent {
    const payload = decodePayload(message.content);
    const contract = contractOf(payload);
    const properties = message.properties as { messageId?: unknown; timestamp?: unknown };

    // Так в логе и диагностике видно, какое именно событие отклонено (§22.2). Только корректные
    // UUID: остальные значения payload в лог не пишутся.
    const ids = identifiersOf(payload);
    state.eventId =
      contract === 'original' ? lowerUuid(properties.messageId) : (ids.eventId ?? undefined);
    state.betId = ids.betId;
    state.playerId = ids.playerId;
    state.correlationId ??= state.eventId;
    this.logger.assign({
      contract,
      ...definedFields({
        eventId: state.eventId,
        betId: state.betId,
        playerId: state.playerId,
        correlationId: state.correlationId,
      }),
    });

    const { event } = this.parser.parse(payload, {
      routingEventType: state.delivery.eventType,
      messageId: properties.messageId,
      betVersionHeader: message.properties.headers?.[HEADERS.betVersion],
      amqpTimestamp: properties.timestamp,
      receivedAtMs,
    });
    state.eventType = event.eventType;
    state.eventId = event.eventId;
    state.betId = event.betId;
    state.playerId = event.playerId;
    this.logger.assign({
      eventId: event.eventId,
      betVersion: event.betVersion,
      schemaVersion: event.schemaVersion,
    });
    return event;
  }

  private dispatch(event: BetEvent): Promise<HandlerResult> {
    return event.eventType === 'bet.settled'
      ? this.settledHandler.handle(event)
      : this.rollbackHandler.handle(event);
  }

  private async onFailure(
    message: ConsumeMessage,
    controls: MessageControls,
    error: unknown,
    state: MessageState,
  ): Promise<ProcessingOutcome> {
    const { errorCode, category } = classifyFailure(error);
    const details = error instanceof EventProcessingError ? withoutBoundFields(error.details) : {};
    const errorFields = { ...details, ...describeError(error) };
    const durationMs = elapsedMs(state.startedAt);
    const { attempt } = state.delivery;
    this.metrics.betEventsFailed.inc({ event_type: state.label, error_code: errorCode });

    if (errorCode === ErrorCode.DATABASE_UNAVAILABLE) {
      // Недоступность PostgreSQL — не свойство события: попытка не расходуется, событие ждёт
      // в очереди, пока consumers на паузе (DEC-037).
      await this.guard.pauseUntilDatabaseAvailable();
      controls.requeue();
      this.logger.warn(
        { errorCode, action: 'requeue', durationMs, ...errorFields },
        'Database unavailable, event returned to the queue',
      );
      this.record(state, 'PROCESSING_FAILED', {
        errorCode,
        message: 'Database unavailable, event returned to the queue',
      });
      return 'requeued';
    }

    const eventRoutingKey = state.eventType;
    const delayMs = this.retryDelaysMs[attempt];
    if (category === 'retryable' && eventRoutingKey !== undefined && delayMs !== undefined) {
      const nextAttempt = attempt + 1;
      try {
        await this.rabbitmq.publishRetry(message, {
          eventRoutingKey,
          attempt: nextAttempt,
          delayMs,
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
        this.record(state, 'PROCESSING_FAILED', {
          errorCode,
          message: 'Failed to schedule retry, event returned to the queue',
        });
        return 'requeued';
      }
      controls.ack();
      this.metrics.betEventRetries.inc({ event_type: state.label, error_code: errorCode });

      const fields = {
        errorCode,
        nextRetryAttempt: nextAttempt,
        maxRetryAttempts: this.retryDelaysMs.length,
        retryDelayMs: delayMs,
        durationMs,
        ...errorFields,
      };
      if (ORDERING_WAITS.has(errorCode)) {
        this.logger.warn(fields, 'Bet event scheduled for retry');
      } else {
        this.logger.error({ ...fields, action: 'retry' }, 'Failed to process bet event');
      }
      this.record(state, 'RETRY_SCHEDULED', {
        errorCode,
        attempt: nextAttempt,
        message:
          `Retry ${nextAttempt} of ${this.retryDelaysMs.length} in ${delayMs} ms: ` +
          errorFields.errorMessage,
      });
      return 'retry';
    }

    const reason =
      category !== 'retryable'
        ? category
        : eventRoutingKey === undefined
          ? 'unknown_event_type'
          : 'retries_exhausted';
    const via = await this.deadLetter(message, controls, state, { errorCode, category });
    this.metrics.betEventDeadLettered.inc({ event_type: state.label, error_code: errorCode });

    const fields = {
      errorCode,
      errorCategory: categoryLabel(category),
      action: 'dead_letter',
      deadLetteredVia: via,
      reason,
      durationMs,
      ...errorFields,
    };
    if (category === 'conflict') {
      this.logger.warn(fields, 'Bet state conflict, event sent to DLQ');
    } else {
      this.logger.error(fields, 'Failed to process bet event, event sent to DLQ');
    }
    this.record(state, 'DEAD_LETTERED', {
      errorCode,
      message: `${categoryLabel(category)} (${reason}): ${errorFields.errorMessage}`,
    });
    return 'dead_lettered';
  }

  /**
   * Явная публикация копии в DLQ типа события (bet.dlx, `failed.<тип>`) с метаданными отказа
   * и publisher confirm; после подтверждения — ACK оригинала. Публикация не удалась —
   * reject без requeue: брокер переносит оригинал через DLX очереди по исходному routing key,
   * без метаданных отказа, но без потери и без бесконечного requeue (§29.1).
   */
  private async deadLetter(
    message: ConsumeMessage,
    controls: MessageControls,
    state: MessageState,
    failure: FailureClassification,
  ): Promise<'publish' | 'reject'> {
    try {
      await this.rabbitmq.publishDeadLetter(message, {
        eventRoutingKey: state.eventType,
        originalRoutingKey: state.delivery.routingKey,
        errorCode: failure.errorCode,
        errorCategory: categoryLabel(failure.category),
        attempt: state.delivery.attempt,
        eventId: state.eventId,
        correlationId: state.correlationId,
      });
    } catch (publishError) {
      controls.reject();
      this.logger.error(
        { errorCode: failure.errorCode, action: 'reject', ...describeError(publishError) },
        'Failed to publish event to DLQ, rejected to the queue dead-letter exchange',
      );
      return 'reject';
    }
    controls.ack();
    return 'publish';
  }

  /** Обработка ошибки сама завершилась ошибкой: reject в DLX очереди, учёт в метриках. */
  private deadLetterUnexpected(
    controls: MessageControls,
    error: unknown,
    state: MessageState,
  ): ProcessingOutcome {
    controls.reject();
    this.metrics.betEventDeadLettered.inc({
      event_type: state.label,
      error_code: ErrorCode.UNEXPECTED_ERROR,
    });
    this.logger.error(
      {
        errorCode: ErrorCode.UNEXPECTED_ERROR,
        action: 'dead_letter',
        reason: 'failure_handling_failed',
        durationMs: elapsedMs(state.startedAt),
        ...describeError(error),
      },
      'Failed to handle a bet event failure, event sent to DLQ',
    );
    this.record(state, 'DEAD_LETTERED', {
      errorCode: ErrorCode.UNEXPECTED_ERROR,
      message: 'Failed to handle a bet event failure',
    });
    return 'dead_lettered';
  }

  /** Диагностика — best effort: никогда не влияет на обработку сообщения. */
  private record(
    state: MessageState,
    stage: DiagnosticStage,
    extra: Pick<DiagnosticRecord, 'errorCode' | 'message' | 'attempt'> = {},
  ): void {
    try {
      this.diagnostics.record({
        stage,
        eventId: state.eventId,
        eventType: state.eventType,
        betId: state.betId,
        playerId: state.playerId,
        correlationId: state.correlationId,
        routingKey: state.delivery.routingKey,
        queue: BET_EVENTS_QUEUE,
        attempt: state.delivery.attempt,
        redelivered: state.redelivered,
        ...extra,
      });
    } catch (error) {
      this.logger.warn({ stage, ...describeError(error) }, 'Failed to record event diagnostics');
    }
  }
}

/**
 * Тип события и номер попытки по транспортным данным (§29.1, §29.3).
 *
 * Retry-копия возвращается из retry-очереди с routing key `retry.<метка>`, поэтому тип берётся
 * из x-original-routing-key — но только если x-death подтверждает, что копия истекла (TTL)
 * в одной из наших retry-очередей: такие заголовки ставит только сам сервис. Иначе тип —
 * routing key доставки, а x-retry-attempt игнорируется. Номер попытки не больше числа задержек.
 */
export function deliveryOf(
  message: ConsumeMessage,
  retryQueues: ReadonlySet<string>,
  maxAttempt: number,
): Delivery {
  const headers = (message.properties.headers ?? {}) as Record<string, unknown>;
  const headerAttempt = retryAttemptOf(headers[HEADERS.retryAttempt]);
  const fromRetry = cameFromRetryQueue(headers['x-death'], retryQueues);
  const original = headers[HEADERS.originalRoutingKey];
  const routingKey =
    fromRetry && typeof original === 'string' && isEventRoutingKey(original)
      ? original
      : message.fields.routingKey;
  return {
    routingKey,
    eventType: isEventRoutingKey(routingKey) ? routingKey : undefined,
    attempt: fromRetry ? Math.min(headerAttempt, maxAttempt) : 0,
    ignoredAttempt: !fromRetry && headerAttempt > 0 ? headerAttempt : undefined,
  };
}

/** Классификация ошибки для политики ACK/retry/DLQ (§8.4, §29.3). */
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

/** Значение заголовка x-retry-attempt: целое больше нуля, иначе 0. */
function retryAttemptOf(value: unknown): number {
  const attempt = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 0;
}

/** Брокер записал в x-death, что сообщение истекло (TTL) именно в нашей retry-очереди. */
function cameFromRetryQueue(deaths: unknown, retryQueues: ReadonlySet<string>): boolean {
  if (!Array.isArray(deaths)) {
    return false;
  }
  return deaths.some((death: unknown) => {
    if (typeof death !== 'object' || death === null) {
      return false;
    }
    const { queue, reason } = death as { queue?: unknown; reason?: unknown };
    return typeof queue === 'string' && retryQueues.has(queue) && reason === 'expired';
  });
}

type EventIdentifiers = Partial<Record<'eventId' | 'betId' | 'playerId', string>>;

/** eventId, betId и playerId из payload — только корректные UUID, в нижнем регистре. */
function identifiersOf(payload: Record<string, unknown>): EventIdentifiers {
  const ids: EventIdentifiers = {};
  for (const field of ['eventId', 'betId', 'playerId'] as const) {
    const value = lowerUuid(payload[field]);
    if (value !== undefined) {
      ids[field] = value;
    }
  }
  return ids;
}

function lowerUuid(value: unknown): string | undefined {
  return isAnyUuid(value) ? value.toLowerCase() : undefined;
}

function definedFields(fields: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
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
      return value.slice(0, 128);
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
