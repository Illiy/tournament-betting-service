import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import {
  HEADERS,
  PRODUCER_APP_ID,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import {
  type RabbitMQService,
  UnroutableMessageError,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import { BetRollbackEventDto } from '../../../apps/api/src/modules/events/dto/bet-rollback-event.dto';
import { BetSettledEventDto } from '../../../apps/api/src/modules/events/dto/bet-settled-event.dto';
import type { EventDiagnosticsRepository } from '../../../apps/api/src/modules/events/event-diagnostics.repository';
import {
  BetEventProducer,
  EventPublishError,
} from '../../../apps/api/src/modules/events/producers/bet-event.producer';

const BET_ID = '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01';
const PLAYER_ID = '550e8400-e29b-41d4-a716-446655440000';
const EVENT_ID = 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e';

type Published = [string, Buffer, Record<string, unknown> & { headers: Record<string, unknown> }];

function setup(publish: jest.Mock = jest.fn().mockResolvedValue(undefined)) {
  const rabbitmq = { publishEvent: publish };
  const diagnostics = { record: jest.fn() };
  const producer = new BetEventProducer(
    rabbitmq as unknown as RabbitMQService,
    diagnostics as unknown as EventDiagnosticsRepository,
  );
  const published = (index = 0): Published => rabbitmq.publishEvent.mock.calls[index] as Published;
  return { producer, rabbitmq, diagnostics, published };
}

/** Producer событий (§29.2): контракт v1.4 и гарантии публикации. */
describe('BetEventProducer', () => {
  it('builds a valid bet.settled: schemaVersion 1, betVersion 1, net winAmount', () => {
    const event = BetEventProducer.settled({ currency: 'EUR', stake: '50.00', winAmount: '70.50' });

    expect(event).toMatchObject({
      eventType: 'bet.settled',
      schemaVersion: 1,
      betVersion: 1,
      currency: 'EUR',
      stake: '50.00',
      winAmount: '70.50',
    });
    expect(validateSync(plainToInstance(BetSettledEventDto, event))).toEqual([]);
    expect(new Set([event.eventId, event.betId, event.playerId]).size).toBe(3);
  });

  it('builds a valid bet.rollback with betVersion 2 by default', () => {
    const event = BetEventProducer.rollback({ betId: BET_ID, playerId: PLAYER_ID });

    expect(event).toMatchObject({ eventType: 'bet.rollback', schemaVersion: 1, betVersion: 2 });
    expect(validateSync(plainToInstance(BetRollbackEventDto, event))).toEqual([]);
  });

  it('keeps an explicit schemaVersion and betVersion, even an invalid one, for DLQ tests', () => {
    const event = BetEventProducer.settled({
      currency: 'USD',
      stake: '1',
      winAmount: '0',
      schemaVersion: 2,
      betVersion: 5,
    });

    expect(event).toMatchObject({ schemaVersion: 2, betVersion: 5 });
  });

  it('publishes a JSON message with messageId = eventId, x-bet-version and tracing metadata', async () => {
    const { producer, published } = setup();

    const event = await producer.publishSettled(
      { currency: 'USD', stake: '10', winAmount: '25.50', betVersion: 1 },
      { correlationId: 'chain-42' },
    );

    const [routingKey, body, properties] = published();
    expect(routingKey).toBe('bet.settled');
    expect(JSON.parse(body.toString('utf8'))).toEqual(event);
    expect(properties).toMatchObject({
      contentType: 'application/json',
      messageId: event.eventId,
      correlationId: 'chain-42',
      type: 'bet.settled',
      appId: PRODUCER_APP_ID,
      timestamp: Math.floor(Date.parse(event.occurredAt) / 1000),
    });
    expect(properties.headers[HEADERS.betVersion]).toBe(1);
    expect(properties.headers[HEADERS.traceparent]).toMatch(/^00-[\da-f]{32}-[\da-f]{16}-01$/);
  });

  it('uses the event id as the correlation id by default and records PUBLISH_ACCEPTED', async () => {
    const { producer, published, diagnostics } = setup();

    const event = await producer.publishRollback({ betId: BET_ID, playerId: PLAYER_ID });

    expect(published()[2]).toMatchObject({
      messageId: event.eventId,
      correlationId: event.eventId,
    });
    expect(published()[2].headers[HEADERS.betVersion]).toBe(2);
    expect(diagnostics.record).toHaveBeenCalledWith({
      stage: 'PUBLISH_ACCEPTED',
      eventId: event.eventId,
      eventType: 'bet.rollback',
      betId: BET_ID,
      playerId: PLAYER_ID,
      correlationId: event.eventId,
      routingKey: 'bet.rollback',
      message: undefined,
    });
  });

  it('publishes the original task format: no envelope, eventId in messageId, betVersion in a header', async () => {
    const { producer, published } = setup();

    const event = await producer.publishSettled(
      {
        currency: 'EUR',
        stake: '50.00',
        winAmount: '70.50',
        betVersion: 1,
        occurredAt: '2026-05-04T10:15:30.750Z',
      },
      { format: 'original' },
    );

    const [routingKey, body, properties] = published();
    expect(routingKey).toBe('bet.settled');
    expect(JSON.parse(body.toString('utf8'))).toEqual({
      betId: event.betId,
      playerId: event.playerId,
      currency: 'EUR',
      stake: '50.00',
      winAmount: '70.50',
      settledAt: event.settledAt,
    });
    expect(properties).toMatchObject({
      messageId: event.eventId,
      type: 'bet.settled',
      timestamp: Math.floor(Date.parse('2026-05-04T10:15:30.750Z') / 1000),
    });
    expect(properties.headers[HEADERS.betVersion]).toBe(1);
  });

  it('strips only the envelope fields from the original payload', () => {
    const event = BetEventProducer.rollback({ betId: BET_ID, playerId: PLAYER_ID });

    expect(BetEventProducer.original(event)).toEqual({ betId: BET_ID, playerId: PLAYER_ID });
    expect(event).toHaveProperty('eventId');
  });

  describe('publish status (§29.2)', () => {
    it.each([
      [
        'UNROUTABLE',
        () => new UnroutableMessageError('bet.events', 'bet.settled'),
        'Message to exchange "bet.events" with routing key "bet.settled" was not routed',
      ],
      ['PUBLISH_FAILED', () => new Error('publisher nack'), 'publisher nack'],
    ])('reports %s without throwing', async (status, error, message) => {
      const { producer, diagnostics } = setup(jest.fn().mockRejectedValue(error()));
      const event = BetEventProducer.settled({ currency: 'USD', stake: '1', winAmount: '1' });

      const result = await producer.publish(event, { correlationId: 'chain-1' });

      expect(result).toEqual({
        status,
        eventId: event.eventId,
        correlationId: 'chain-1',
        error: message,
      });
      expect(diagnostics.record).toHaveBeenCalledWith(
        expect.objectContaining({ stage: status, eventId: event.eventId, message }),
      );
    });

    it('throws EventPublishError from publishSettled when the broker does not accept it', async () => {
      const { producer } = setup(jest.fn().mockRejectedValue(new Error('publisher nack')));

      await expect(
        producer.publishSettled({ currency: 'USD', stake: '1', winAmount: '1' }),
      ).rejects.toBeInstanceOf(EventPublishError);
    });

    it('works without diagnostics (CLI processes without PostgreSQL)', async () => {
      const rabbitmq = { publishEvent: jest.fn().mockResolvedValue(undefined) };
      const producer = new BetEventProducer(rabbitmq as unknown as RabbitMQService);

      const result = await producer.publishRaw('bet.settled', { eventType: 'bet.settled' });

      expect(result.status).toBe('PUBLISH_ACCEPTED');
    });
  });

  describe('publishRaw (Developer Console, DLQ tests)', () => {
    it('publishes an arbitrary payload as is', async () => {
      const { producer, published } = setup();

      const result = await producer.publishRaw('bet.settled', {
        eventType: 'bet.settled',
        winAmount: -1,
      });

      expect(JSON.parse(published()[1].toString('utf8'))).toEqual({
        eventType: 'bet.settled',
        winAmount: -1,
      });
      expect(result).toEqual({
        status: 'PUBLISH_ACCEPTED',
        eventId: published()[2].messageId,
        correlationId: published()[2].messageId,
      });
    });

    it('uses the payload eventId and betVersion for messageId and x-bet-version', async () => {
      const { producer, published } = setup();

      await producer.publishRaw('bet.rollback', {
        eventId: EVENT_ID.toUpperCase(),
        betVersion: 2,
        betId: BET_ID,
        playerId: PLAYER_ID,
      });

      expect(published()[2]).toMatchObject({ messageId: EVENT_ID, correlationId: EVENT_ID });
      expect(published()[2].headers[HEADERS.betVersion]).toBe(2);
    });

    it('takes messageId, correlationId and x-bet-version from the options', async () => {
      const { producer, published } = setup();

      const result = await producer.publishRaw(
        'bet.settled',
        { betId: BET_ID },
        { eventId: EVENT_ID, correlationId: 'chain-7', betVersionHeader: '3' },
      );

      expect(published()[2]).toMatchObject({ messageId: EVENT_ID, correlationId: 'chain-7' });
      expect(published()[2].headers[HEADERS.betVersion]).toBe('3');
      expect(result).toMatchObject({ eventId: EVENT_ID, correlationId: 'chain-7' });
    });

    it('sends no x-bet-version when the payload has no valid betVersion', async () => {
      const { producer, published } = setup();

      await producer.publishRaw('bet.settled', { betVersion: 0 });
      await producer.publishRaw('bet.settled', 'not an object');

      expect(published(0)[2].headers).not.toHaveProperty(HEADERS.betVersion);
      expect(published(1)[2].headers).not.toHaveProperty(HEADERS.betVersion);
      expect(JSON.parse(published(1)[1].toString('utf8'))).toBe('not an object');
    });
  });

  it('sends occurredAt as the AMQP timestamp, or the current time when it is not a date', async () => {
    const { producer, rabbitmq } = setup();

    await producer.publishRollback({
      betId: BET_ID,
      playerId: PLAYER_ID,
      occurredAt: '2026-01-01T00:00:00Z',
    });
    const before = Math.floor(Date.now() / 1000);
    await producer.publishRollback({
      betId: BET_ID,
      playerId: PLAYER_ID,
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
