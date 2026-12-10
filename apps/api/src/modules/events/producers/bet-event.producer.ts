import { randomBytes, randomUUID } from 'node:crypto';

import { Injectable, Optional } from '@nestjs/common';

import { isAnyUuid } from '../../../common/decorators/validation.decorators';
import { describeError } from '../../../common/utils/sanitize.util';
import {
  type EventRoutingKey,
  HEADERS,
  PRODUCER_APP_ID,
} from '../../../infrastructure/rabbitmq/rabbitmq.constants';
import {
  RabbitMQService,
  UnroutableMessageError,
} from '../../../infrastructure/rabbitmq/rabbitmq.service';
import { EventDiagnosticsRepository } from '../event-diagnostics.repository';
import {
  type BetEvent,
  type BetRollbackEvent,
  type BetSettledEvent,
  ENVELOPE_FIELDS,
} from '../interfaces/bet-event.interface';
import { positiveInt32 } from '../validation/event-parser';

/**
 * Формат payload (§5.1, §27.1): расширенный или исходный из задания — без eventId, eventType,
 * schemaVersion, betVersion и occurredAt. В исходном формате eventId передаётся в AMQP
 * messageId, а betVersion — в заголовке x-bet-version.
 */
export type EventFormat = 'extended' | 'original';

export const EVENT_FORMATS: readonly EventFormat[] = ['extended', 'original'];

/**
 * Результат публикации (§29.2). Подтверждение брокера — не обработка: PUBLISH_ACCEPTED значит
 * только, что брокер принял сообщение и доставил его в очередь; итог обработки — отдельные
 * стадии PROCESSING_* в диагностике.
 */
export type PublishStatus = 'PUBLISH_ACCEPTED' | 'PUBLISH_FAILED' | 'UNROUTABLE';

export interface PublishResult {
  status: PublishStatus;
  eventId: string;
  correlationId: string;
  /** Причина отказа публикации (без секретов): для PUBLISH_FAILED и UNROUTABLE. */
  error?: string;
}

export interface PublishOptions {
  /** Идентификатор цепочки обработки; по умолчанию — eventId. */
  correlationId?: string;
  /** Формат payload; по умолчанию расширенный. */
  format?: EventFormat;
}

export interface RawPublishOptions {
  /** AMQP messageId; по умолчанию — eventId из payload (если это UUID), иначе новый UUID. */
  eventId?: string;
  correlationId?: string;
  /**
   * Заголовок x-bet-version; по умолчанию — betVersion из payload, если он положительный
   * integer. Без значения заголовок не ставится (так проверяется отказ исходного формата).
   */
  betVersionHeader?: number | string;
  /** AMQP timestamp, секунды Unix; по умолчанию — текущее время. */
  timestamp?: number;
}

export type SettledEventInput = Partial<BetSettledEvent> &
  Pick<BetSettledEvent, 'currency' | 'stake' | 'winAmount'>;
export type RollbackEventInput = Partial<BetRollbackEvent> &
  Pick<BetRollbackEvent, 'betId' | 'playerId'>;

/** Брокер не принял событие: публикация не подтверждена или не маршрутизирована. */
export class EventPublishError extends Error {
  constructor(readonly result: PublishResult) {
    super(`Event ${result.eventId} was not published: ${result.status}`);
    this.name = 'EventPublishError';
  }
}

/** Текущая версия JSON-схемы, которую публикует Producer. */
export const CURRENT_SCHEMA_VERSION = 1;

/**
 * Producer событий (§29.2): `bet.events` с routing key, равным типу события; persistent,
 * mandatory, publisher confirm, messageId = eventId, contentType application/json,
 * correlationId, AMQP timestamp = occurredAt и заголовок x-bet-version.
 *
 * Producer гарантирует порядок событий одной ставки (§27.3): версии публикуются по очереди,
 * следующая — после подтверждения брокером предыдущей.
 *
 * Producer не валидирует payload: им же можно отправить заведомо некорректное событие и
 * проверить попадание в DLQ. Consumer проверяет каждое сообщение независимо (§26.1).
 */
@Injectable()
export class BetEventProducer {
  constructor(
    private readonly rabbitmq: RabbitMQService,
    // Нет в CLI-процессах без PostgreSQL: там статус публикации только возвращается.
    @Optional() private readonly diagnostics?: EventDiagnosticsRepository,
  ) {}

  /** Строит `bet.settled`, дополняя недостающие поля (UUID, betVersion 1, текущее время). */
  static settled(input: SettledEventInput): BetSettledEvent {
    const now = new Date().toISOString();
    return {
      eventId: input.eventId ?? randomUUID(),
      eventType: 'bet.settled',
      schemaVersion:
        input.schemaVersion === undefined ? CURRENT_SCHEMA_VERSION : input.schemaVersion,
      betVersion: input.betVersion ?? 1,
      occurredAt: input.occurredAt ?? now,
      betId: input.betId ?? randomUUID(),
      playerId: input.playerId ?? randomUUID(),
      currency: input.currency,
      stake: input.stake,
      winAmount: input.winAmount,
      settledAt: input.settledAt ?? now,
    };
  }

  /** Строит `bet.rollback` (по умолчанию betVersion 2 — следующая после settlement). */
  static rollback(input: RollbackEventInput): BetRollbackEvent {
    return {
      eventId: input.eventId ?? randomUUID(),
      eventType: 'bet.rollback',
      schemaVersion:
        input.schemaVersion === undefined ? CURRENT_SCHEMA_VERSION : input.schemaVersion,
      betVersion: input.betVersion ?? 2,
      occurredAt: input.occurredAt ?? new Date().toISOString(),
      betId: input.betId,
      playerId: input.playerId,
    };
  }

  /** Payload события в исходном формате задания: без полей расширения (§5.1). */
  static original(event: BetEvent): Record<string, unknown> {
    const payload: Record<string, unknown> = { ...event };
    for (const field of ENVELOPE_FIELDS) {
      delete payload[field];
    }
    return payload;
  }

  /** Публикует settlement; брокер не принял — EventPublishError. */
  async publishSettled(
    input: SettledEventInput,
    options: PublishOptions = {},
  ): Promise<BetSettledEvent> {
    const event = BetEventProducer.settled(input);
    await this.publishOrThrow(event, options);
    return event;
  }

  /** Публикует rollback; брокер не принял — EventPublishError. */
  async publishRollback(
    input: RollbackEventInput,
    options: PublishOptions = {},
  ): Promise<BetRollbackEvent> {
    const event = BetEventProducer.rollback(input);
    await this.publishOrThrow(event, options);
    return event;
  }

  /** Публикует событие и возвращает статус публикации (без исключения при отказе брокера). */
  async publish(event: BetEvent, options: PublishOptions = {}): Promise<PublishResult> {
    const payload = options.format === 'original' ? BetEventProducer.original(event) : event;
    return this.publishRaw(event.eventType, payload, {
      eventId: event.eventId,
      correlationId: options.correlationId,
      betVersionHeader: event.betVersion,
      timestamp: unixSeconds(event.occurredAt),
    });
  }

  async publishOrThrow(event: BetEvent, options: PublishOptions = {}): Promise<void> {
    const result = await this.publish(event, options);
    if (result.status !== 'PUBLISH_ACCEPTED') {
      throw new EventPublishError(result);
    }
  }

  /**
   * Публикация произвольного payload (Developer Console, проверка валидации и DLQ). Отказ
   * брокера не бросает исключение, а возвращается статусом PUBLISH_FAILED или UNROUTABLE.
   */
  async publishRaw(
    routingKey: EventRoutingKey,
    payload: unknown,
    options: RawPublishOptions = {},
  ): Promise<PublishResult> {
    const fields = typeof payload === 'object' && payload !== null ? payload : {};
    const {
      eventId: payloadEventId,
      betVersion,
      betId,
      playerId,
    } = fields as Record<string, unknown>;
    const eventId =
      options.eventId ?? (isAnyUuid(payloadEventId) ? payloadEventId.toLowerCase() : randomUUID());
    const correlationId = options.correlationId ?? eventId;
    const betVersionHeader = options.betVersionHeader ?? positiveInt32(betVersion);

    const headers: Record<string, unknown> = { [HEADERS.traceparent]: newTraceparent() };
    if (betVersionHeader !== undefined) {
      headers[HEADERS.betVersion] = betVersionHeader;
    }

    let result: PublishResult;
    try {
      await this.rabbitmq.publishEvent(routingKey, Buffer.from(JSON.stringify(payload), 'utf8'), {
        contentType: 'application/json',
        contentEncoding: 'utf-8',
        messageId: eventId,
        correlationId,
        type: routingKey,
        appId: PRODUCER_APP_ID,
        timestamp: options.timestamp ?? Math.floor(Date.now() / 1000),
        headers,
      });
      result = { status: 'PUBLISH_ACCEPTED', eventId, correlationId };
    } catch (error) {
      result = {
        status: error instanceof UnroutableMessageError ? 'UNROUTABLE' : 'PUBLISH_FAILED',
        eventId,
        correlationId,
        error: describeError(error).errorMessage,
      };
    }

    this.diagnostics?.record({
      stage: result.status,
      eventId,
      eventType: routingKey,
      betId,
      playerId,
      correlationId,
      routingKey,
      message: result.error,
    });
    return result;
  }
}

/** Время события в секундах Unix для AMQP timestamp; некорректная строка — текущее время. */
function unixSeconds(value: string): number {
  const milliseconds = Date.parse(value);
  return Math.floor((Number.isNaN(milliseconds) ? Date.now() : milliseconds) / 1000);
}

/** Новый W3C traceparent: version-traceId-spanId-flags (§22.8). */
function newTraceparent(): string {
  return `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;
}
