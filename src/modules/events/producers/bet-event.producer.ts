import { randomBytes, randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { HEADERS, PRODUCER_APP_ID } from '../../../infrastructure/rabbitmq/rabbitmq.constants';
import { RabbitMQService } from '../../../infrastructure/rabbitmq/rabbitmq.service';
import {
  type BetEvent,
  type BetRollbackEvent,
  type BetSettledEvent,
  ENVELOPE_FIELDS,
  LIFECYCLE_EVENT_VERSION,
} from '../interfaces/bet-event.interface';

/**
 * Формат payload (DEC-016): расширенный (§5.1–5.2) или исходный из задания — без eventId,
 * eventType, eventVersion и occurredAt. В исходном формате eventId передаётся в AMQP messageId.
 */
export type EventFormat = 'extended' | 'original';

export const EVENT_FORMATS: readonly EventFormat[] = ['extended', 'original'];

export interface PublishOptions {
  /** Идентификатор цепочки обработки; по умолчанию — eventId. */
  correlationId?: string;
  /** Формат payload; по умолчанию расширенный. */
  format?: EventFormat;
}

export interface RawPublishOptions {
  correlationId?: string;
  messageId?: string;
  /** AMQP timestamp, секунды Unix; по умолчанию — текущее время. */
  timestamp?: number;
}

export type SettledEventInput = Partial<BetSettledEvent> &
  Pick<BetSettledEvent, 'currency' | 'stake' | 'winAmount'>;
export type RollbackEventInput = Partial<BetRollbackEvent> &
  Pick<BetRollbackEvent, 'betId' | 'playerId'>;

/**
 * Producer тестовых событий (§1, п. 6). Публикует в `bet.events` с routing key,
 * равным типу события: persistent-сообщение, publisher confirm, messageId = eventId,
 * AMQP timestamp = occurredAt. Событие можно отправить и в исходном формате задания (DEC-016).
 *
 * Producer не валидирует payload: им же можно отправить заведомо некорректное
 * событие и проверить попадание в DLQ.
 */
@Injectable()
export class BetEventProducer {
  constructor(private readonly rabbitmq: RabbitMQService) {}

  /** Строит `bet.settled`, дополняя недостающие поля (UUID, версия 1, текущее время). */
  static settled(input: SettledEventInput): BetSettledEvent {
    const now = new Date().toISOString();
    return {
      eventId: input.eventId ?? randomUUID(),
      eventType: 'bet.settled',
      eventVersion: input.eventVersion ?? LIFECYCLE_EVENT_VERSION['bet.settled'],
      occurredAt: input.occurredAt ?? now,
      betId: input.betId ?? randomUUID(),
      playerId: input.playerId ?? randomUUID(),
      currency: input.currency,
      stake: input.stake,
      winAmount: input.winAmount,
      settledAt: input.settledAt ?? now,
    };
  }

  /** Строит `bet.rollback` (по умолчанию версия 2 — следующая после settlement). */
  static rollback(input: RollbackEventInput): BetRollbackEvent {
    return {
      eventId: input.eventId ?? randomUUID(),
      eventType: 'bet.rollback',
      eventVersion: input.eventVersion ?? LIFECYCLE_EVENT_VERSION['bet.rollback'],
      occurredAt: input.occurredAt ?? new Date().toISOString(),
      betId: input.betId,
      playerId: input.playerId,
    };
  }

  async publishSettled(
    input: SettledEventInput,
    options: PublishOptions = {},
  ): Promise<BetSettledEvent> {
    const event = BetEventProducer.settled(input);
    await this.publish(event, options);
    return event;
  }

  async publishRollback(
    input: RollbackEventInput,
    options: PublishOptions = {},
  ): Promise<BetRollbackEvent> {
    const event = BetEventProducer.rollback(input);
    await this.publish(event, options);
    return event;
  }

  async publish(event: BetEvent, options: PublishOptions = {}): Promise<void> {
    const payload = options.format === 'original' ? BetEventProducer.original(event) : event;
    await this.publishRaw(event.eventType, payload, {
      messageId: event.eventId,
      correlationId: options.correlationId,
      timestamp: unixSeconds(event.occurredAt),
    });
  }

  /** Payload события в исходном формате задания: без полей расширения (§5.1). */
  static original(event: BetEvent): Record<string, unknown> {
    const payload: Record<string, unknown> = { ...event };
    for (const field of ENVELOPE_FIELDS) {
      delete payload[field];
    }
    return payload;
  }

  /** Публикация произвольного payload (для проверки валидации и DLQ). */
  async publishRaw(
    routingKey: string,
    payload: unknown,
    options: RawPublishOptions = {},
  ): Promise<void> {
    const messageId = options.messageId ?? randomUUID();
    await this.rabbitmq.publishEvent(routingKey, Buffer.from(JSON.stringify(payload), 'utf8'), {
      contentType: 'application/json',
      contentEncoding: 'utf-8',
      messageId,
      correlationId: options.correlationId ?? messageId,
      type: routingKey,
      appId: PRODUCER_APP_ID,
      timestamp: options.timestamp ?? Math.floor(Date.now() / 1000),
      headers: { [HEADERS.traceparent]: newTraceparent() },
    });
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
