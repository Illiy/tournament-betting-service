import { randomBytes, randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { HEADERS, PRODUCER_APP_ID } from '../../../infrastructure/rabbitmq/rabbitmq.constants';
import { RabbitMQService } from '../../../infrastructure/rabbitmq/rabbitmq.service';
import type {
  BetEvent,
  BetRollbackEvent,
  BetSettledEvent,
} from '../interfaces/bet-event.interface';

export interface PublishOptions {
  /** Идентификатор цепочки обработки; по умолчанию — eventId. */
  correlationId?: string;
}

export type SettledEventInput = Partial<BetSettledEvent> &
  Pick<BetSettledEvent, 'currency' | 'stake' | 'winAmount'>;
export type RollbackEventInput = Partial<BetRollbackEvent> &
  Pick<BetRollbackEvent, 'betId' | 'playerId'>;

/**
 * Producer тестовых событий (§1, п. 6). Публикует в `bet.events` с routing key,
 * равным типу события: persistent-сообщение, publisher confirm, messageId = eventId.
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
      eventVersion: input.eventVersion ?? 1,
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
      eventVersion: input.eventVersion ?? 2,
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
    await this.publishRaw(event.eventType, event, { messageId: event.eventId, ...options });
  }

  /** Публикация произвольного payload (для проверки валидации и DLQ). */
  async publishRaw(
    routingKey: string,
    payload: unknown,
    options: PublishOptions & { messageId?: string } = {},
  ): Promise<void> {
    const messageId = options.messageId ?? randomUUID();
    await this.rabbitmq.publishEvent(routingKey, Buffer.from(JSON.stringify(payload), 'utf8'), {
      contentType: 'application/json',
      contentEncoding: 'utf-8',
      messageId,
      correlationId: options.correlationId ?? messageId,
      type: routingKey,
      appId: PRODUCER_APP_ID,
      timestamp: Math.floor(Date.now() / 1000),
      headers: { [HEADERS.traceparent]: newTraceparent() },
    });
  }
}

/** Новый W3C traceparent: version-traceId-spanId-flags (§22.8). */
function newTraceparent(): string {
  return `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;
}
