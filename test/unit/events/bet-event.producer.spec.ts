import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { HEADERS, PRODUCER_APP_ID } from '../../../src/infrastructure/rabbitmq/rabbitmq.constants';
import type { RabbitMQService } from '../../../src/infrastructure/rabbitmq/rabbitmq.service';
import { BetRollbackEventDto } from '../../../src/modules/events/dto/bet-rollback-event.dto';
import { BetSettledEventDto } from '../../../src/modules/events/dto/bet-settled-event.dto';
import { BetEventProducer } from '../../../src/modules/events/producers/bet-event.producer';

/** Producer тестовых событий (§1, п. 6): контракт и свойства сообщения. */
describe('BetEventProducer', () => {
  it('builds a valid bet.settled with generated ids and version 1', () => {
    const event = BetEventProducer.settled({
      currency: 'EUR',
      stake: '50.00',
      winAmount: '120.50',
    });

    expect(event).toMatchObject({ eventType: 'bet.settled', eventVersion: 1, currency: 'EUR' });
    expect(validateSync(plainToInstance(BetSettledEventDto, event))).toEqual([]);
    expect(new Set([event.eventId, event.betId, event.playerId]).size).toBe(3);
  });

  it('builds a valid bet.rollback with version 2 by default', () => {
    const event = BetEventProducer.rollback({
      betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
      playerId: '550e8400-e29b-41d4-a716-446655440000',
    });

    expect(event).toMatchObject({ eventType: 'bet.rollback', eventVersion: 2 });
    expect(validateSync(plainToInstance(BetRollbackEventDto, event))).toEqual([]);
  });

  it('publishes a persistent JSON message routed by event type with tracing metadata', async () => {
    const rabbitmq = { publishEvent: jest.fn().mockResolvedValue(undefined) };
    const producer = new BetEventProducer(rabbitmq as unknown as RabbitMQService);

    const event = await producer.publishSettled(
      { currency: 'USD', stake: '10', winAmount: '25.50' },
      { correlationId: 'chain-42' },
    );

    expect(rabbitmq.publishEvent).toHaveBeenCalledTimes(1);
    const [routingKey, body, properties] = rabbitmq.publishEvent.mock.calls[0] as [
      string,
      Buffer,
      Record<string, unknown> & { headers: Record<string, string> },
    ];
    expect(routingKey).toBe('bet.settled');
    expect(JSON.parse(body.toString('utf8'))).toEqual(event);
    expect(properties).toMatchObject({
      contentType: 'application/json',
      messageId: event.eventId,
      correlationId: 'chain-42',
      type: 'bet.settled',
      appId: PRODUCER_APP_ID,
    });
    expect(properties.headers[HEADERS.traceparent]).toMatch(/^00-[\da-f]{32}-[\da-f]{16}-01$/);
  });

  it('uses the event id as the correlation id by default', async () => {
    const rabbitmq = { publishEvent: jest.fn().mockResolvedValue(undefined) };
    const producer = new BetEventProducer(rabbitmq as unknown as RabbitMQService);

    const event = await producer.publishRollback({
      betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
      playerId: '550e8400-e29b-41d4-a716-446655440000',
    });

    expect(rabbitmq.publishEvent.mock.calls[0]?.[2]).toMatchObject({
      messageId: event.eventId,
      correlationId: event.eventId,
    });
  });

  it('can publish an arbitrary payload to test the DLQ', async () => {
    const rabbitmq = { publishEvent: jest.fn().mockResolvedValue(undefined) };
    const producer = new BetEventProducer(rabbitmq as unknown as RabbitMQService);

    await producer.publishRaw('bet.settled', { eventType: 'bet.settled', winAmount: -1 });

    const [, body] = rabbitmq.publishEvent.mock.calls[0] as [string, Buffer];
    expect(JSON.parse(body.toString('utf8'))).toEqual({ eventType: 'bet.settled', winAmount: -1 });
  });

  it('publishes the original task format: no envelope, the event id in messageId', async () => {
    const rabbitmq = { publishEvent: jest.fn().mockResolvedValue(undefined) };
    const producer = new BetEventProducer(rabbitmq as unknown as RabbitMQService);

    const event = await producer.publishSettled(
      {
        currency: 'EUR',
        stake: '50.00',
        winAmount: '120.50',
        occurredAt: '2026-05-04T10:15:30.750Z',
      },
      { format: 'original' },
    );

    const [routingKey, body, properties] = rabbitmq.publishEvent.mock.calls[0] as [
      string,
      Buffer,
      Record<string, unknown>,
    ];
    expect(routingKey).toBe('bet.settled');
    expect(JSON.parse(body.toString('utf8'))).toEqual({
      betId: event.betId,
      playerId: event.playerId,
      currency: 'EUR',
      stake: '50.00',
      winAmount: '120.50',
      settledAt: event.settledAt,
    });
    expect(properties).toMatchObject({
      messageId: event.eventId,
      type: 'bet.settled',
      timestamp: Math.floor(Date.parse('2026-05-04T10:15:30.750Z') / 1000),
    });
  });

  it('strips only the envelope fields from the original payload', () => {
    const event = BetEventProducer.rollback({
      betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
      playerId: '550e8400-e29b-41d4-a716-446655440000',
    });

    expect(BetEventProducer.original(event)).toEqual({
      betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
      playerId: '550e8400-e29b-41d4-a716-446655440000',
    });
    expect(event).toHaveProperty('eventId');
  });

  it('sends occurredAt as the AMQP timestamp, or the current time when it is not a date', async () => {
    const rabbitmq = { publishEvent: jest.fn().mockResolvedValue(undefined) };
    const producer = new BetEventProducer(rabbitmq as unknown as RabbitMQService);

    await producer.publishRollback({
      betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
      playerId: '550e8400-e29b-41d4-a716-446655440000',
      occurredAt: '2026-01-01T00:00:00Z',
    });
    const before = Math.floor(Date.now() / 1000);
    await producer.publishRollback({
      betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
      playerId: '550e8400-e29b-41d4-a716-446655440000',
      occurredAt: 'not a date',
    });
    const after = Math.floor(Date.now() / 1000);

    const timestamps = rabbitmq.publishEvent.mock.calls.map(
      (call) => (call[2] as { timestamp: number }).timestamp,
    );
    expect(timestamps[0]).toBe(Date.parse('2026-01-01T00:00:00Z') / 1000);
    expect(timestamps[1]).toBeGreaterThanOrEqual(before);
    expect(timestamps[1]).toBeLessThanOrEqual(after);
  });
});
