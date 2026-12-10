import { ErrorCode } from '../../src/common/exceptions/error-codes';
import {
  BET_EVENTS_DEAD_LETTER_QUEUE,
  QUEUES,
} from '../../src/infrastructure/rabbitmq/rabbitmq.constants';
import { UnroutableMessageError } from '../../src/infrastructure/rabbitmq/rabbitmq.service';
import { BetEventProducer } from '../../src/modules/events/producers/bet-event.producer';
import { BrokerProbe } from '../support/broker';
import { findBet, isEventProcessed, resetDatabase } from '../support/database';
import { createE2eApp, type E2eApp } from '../support/e2e';
import { rollbackEvent, settledEvent, uuid } from '../support/events';
import { metricValue } from '../support/metrics';
import { eventually } from '../support/wait';

/**
 * Доставка событий на реальном RabbitMQ: исходный формат задания (DEC-016), регистр UUID,
 * повтор событий, опубликованных в обход bet.events, и немаршрутизируемые публикации
 * (DEC-038), отмена подписки брокером (DEC-039), повторно использованный eventId (DEC-040),
 * ошибки клиента в HTTP API (DEC-026).
 */
describe('Event delivery', () => {
  let e2e: E2eApp;
  let broker: BrokerProbe;

  beforeAll(async () => {
    broker = await BrokerProbe.open();
    await broker.purgeAll();
    e2e = await createE2eApp();
  });

  afterAll(async () => {
    await e2e?.close();
    await broker?.close();
  });

  beforeEach(async () => {
    await broker.purgeAll();
    await resetDatabase(e2e.prisma);
    await e2e.waitUntilConsuming();
    e2e.logs.clear();
  });

  async function metric(name: string, labels: Record<string, string> = {}): Promise<number> {
    return metricValue(await e2e.metrics(), name, labels) ?? 0;
  }

  async function waitForIncrease(
    name: string,
    labels: Record<string, string>,
    before: number,
  ): Promise<void> {
    await eventually(async () => {
      const value = await metric(name, labels);
      if (value <= before) {
        throw new Error(`${name}${JSON.stringify(labels)} is still ${value}`);
      }
    });
  }

  describe('original task format', () => {
    it('processes a settlement and its rollback without the envelope fields', async () => {
      const settled = await e2e.producer.publishSettled(
        { currency: 'EUR', stake: '10.00', winAmount: '100.00' },
        { format: 'original' },
      );
      await e2e.waitForScore(settled.playerId, '108.000000');

      await e2e.producer.publishRollback(
        { betId: settled.betId, playerId: settled.playerId },
        { format: 'original' },
      );
      await e2e.waitForScore(settled.playerId, '0.000000');

      await expect(findBet(e2e.prisma, settled.betId)).resolves.toMatchObject({
        status: 'ROLLED_BACK',
        eventVersion: 2,
      });
      // eventId события исходного формата — AMQP messageId.
      await expect(isEventProcessed(e2e.prisma, settled.eventId)).resolves.toBe(true);
      expect(
        e2e.logs.withMessage('Bet settlement processed', {
          eventId: settled.eventId,
          contract: 'original',
        }),
      ).toHaveLength(1);
    });

    it.each([
      ['without a messageId', {}],
      ['with a messageId that is not a UUID', { messageId: 'order-42' }],
    ])('sends an original-format event %s to the DLQ', async (_case, properties) => {
      const labels = { event_type: 'bet.settled', error_code: ErrorCode.VALIDATION_FAILED };
      const before = await metric('bet_event_dlq_total', labels);
      const event = settledEvent();

      await broker.publish(
        'bet.events',
        'bet.settled',
        BetEventProducer.original(event),
        properties,
      );

      await broker.takeDeadLetters(1);
      expect(await metric('bet_event_dlq_total', labels)).toBe(before + 1);
      expect(await findBet(e2e.prisma, event.betId)).toBeNull();
      expect(e2e.logs.withMessage('Failed to process bet event')[0]).toMatchObject({
        errorCode: ErrorCode.VALIDATION_FAILED,
        violations: ['messageId:isUuid'],
      });
    });

    it('does not fill in a partial envelope: an extended event without eventType goes to the DLQ', async () => {
      const event = settledEvent();
      const { eventType: _type, ...partial } = event;

      await e2e.producer.publishRaw('bet.settled', partial, { messageId: event.eventId });

      const [letter] = await broker.takeDeadLetters(1);
      expect(letter?.messageId).toBe(event.eventId);
      expect(await findBet(e2e.prisma, event.betId)).toBeNull();
    });
  });

  describe('identifiers', () => {
    it('applies a rollback whose UUIDs are in upper case and treats its lower-case copy as a duplicate', async () => {
      const settled = await e2e.producer.publishSettled({
        currency: 'USD',
        stake: '1',
        winAmount: '20.00',
      });
      await e2e.waitForScore(settled.playerId, '20.000000');
      const rollback = rollbackEvent(settled);
      const upper = {
        ...rollback,
        eventId: rollback.eventId.toUpperCase(),
        betId: rollback.betId.toUpperCase(),
        playerId: rollback.playerId.toUpperCase(),
      };

      await e2e.producer.publishRaw('bet.rollback', upper, { messageId: upper.eventId });
      await e2e.waitForScore(settled.playerId, '0.000000');

      const duplicates = await metric('bet_events_duplicate_total', { event_type: 'bet.rollback' });
      await e2e.producer.publish(rollback);
      await waitForIncrease(
        'bet_events_duplicate_total',
        { event_type: 'bet.rollback' },
        duplicates,
      );
      expect(await broker.depth(BET_EVENTS_DEAD_LETTER_QUEUE)).toBe(0);
    });

    it('finds the player of an upper-case X-Player-Id header', async () => {
      const settled = await e2e.producer.publishSettled({
        currency: 'USD',
        stake: '1',
        winAmount: '7.00',
      });
      await e2e.waitForScore(settled.playerId, '7.000000');

      const response = await e2e.http
        .get('/api/v1/leaderboard')
        .set('X-Player-Id', settled.playerId.toUpperCase());

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        currentPlayer: { playerId: settled.playerId, rank: 1, score: '7.000000' },
      });
    });

    it('sends a reused eventId with other content to the DLQ without applying it', async () => {
      const labels = { event_type: 'bet.settled', error_code: ErrorCode.EVENT_ID_CONFLICT };
      const before = await metric('bet_event_dlq_total', labels);
      const original = await e2e.producer.publishSettled({
        currency: 'USD',
        stake: '1',
        winAmount: '5.00',
      });
      await e2e.waitForScore(original.playerId, '5.000000');
      const reused = settledEvent({ eventId: original.eventId, winAmount: '500.00' });

      await e2e.producer.publish(reused);

      const [letter] = await broker.takeDeadLetters(1);
      expect(letter?.messageId).toBe(original.eventId);
      expect(await metric('bet_event_dlq_total', labels)).toBe(before + 1);
      expect(await findBet(e2e.prisma, reused.betId)).toBeNull();
      expect(await e2e.scoreOf(reused.playerId)).toBeNull();
    });
  });

  describe('routing', () => {
    it('returns a retried event to its queue when it was published past bet.events', async () => {
      const labels = { event_type: 'bet.rollback', error_code: ErrorCode.BET_NOT_FOUND };
      const retries = await metric('bet_event_retry_total', labels);
      const settled = settledEvent({ winAmount: '45.00' });
      const rollback = rollbackEvent(settled);

      // Default exchange: routing key — имя очереди, а не тип события.
      await broker.publish('', QUEUES.rollback, rollback, { messageId: rollback.eventId });
      await waitForIncrease('bet_event_retry_total', labels, retries);
      await e2e.producer.publish(settled);

      await eventually(async () => {
        await expect(findBet(e2e.prisma, settled.betId)).resolves.toMatchObject({
          status: 'ROLLED_BACK',
        });
      });
      expect(await broker.depth(BET_EVENTS_DEAD_LETTER_QUEUE)).toBe(0);
    });

    it('refuses a publication that no queue receives instead of losing it', async () => {
      const unroutable = await metric('rabbitmq_errors_total', { kind: 'publish_unroutable' });

      await expect(
        e2e.rabbitmq.publishEvent('bet.unknown', Buffer.from('{}'), {}),
      ).rejects.toBeInstanceOf(UnroutableMessageError);

      expect(await metric('rabbitmq_errors_total', { kind: 'publish_unroutable' })).toBe(
        unroutable + 1,
      );
    });

    it('holds the event while its retry queue is missing and continues once it is back', async () => {
      const retryLabels = { event_type: 'bet.rollback', error_code: ErrorCode.BET_NOT_FOUND };
      const retries = await metric('bet_event_retry_total', retryLabels);
      const unroutable = await metric('rabbitmq_errors_total', { kind: 'publish_unroutable' });
      await broker.deleteQueue(QUEUES.rollbackRetry);
      const settled = settledEvent({ winAmount: '12.00' });

      // Копию для retry некуда положить: публикация возвращена брокером, consumers на паузе.
      await e2e.producer.publish(rollbackEvent(settled));
      await waitForIncrease('rabbitmq_errors_total', { kind: 'publish_unroutable' }, unroutable);
      await eventually(() => {
        expect(e2e.logs.withMessage('Consumers paused', { reason: 'publisher' })).toHaveLength(1);
      });

      // Проверка публикации объявляет топологию заново: retry-очередь восстановлена.
      await eventually(
        () => {
          expect(e2e.logs.withMessage('RabbitMQ publishing is available again')).toHaveLength(1);
        },
        { timeoutMs: 20_000 },
      );
      await waitForIncrease('bet_event_retry_total', retryLabels, retries);
      await e2e.producer.publish(settled);
      await eventually(async () => {
        await expect(findBet(e2e.prisma, settled.betId)).resolves.toMatchObject({
          status: 'ROLLED_BACK',
        });
      });
      expect(await broker.depth(BET_EVENTS_DEAD_LETTER_QUEUE)).toBe(0);
      expect(await metric('app_consumers_paused', { reason: 'publisher' })).toBe(0);
    });

    it('subscribes again after the broker cancels the consumer', async () => {
      const cancelled = await metric('rabbitmq_errors_total', { kind: 'consumer_cancelled' });

      // Удаление очереди: брокер отменяет подписку (basic.cancel).
      await broker.deleteQueue(QUEUES.settled);
      await waitForIncrease('rabbitmq_errors_total', { kind: 'consumer_cancelled' }, cancelled);
      expect(
        e2e.logs.withMessage('Consumer cancelled by the broker, resubscribing', {
          queue: QUEUES.settled,
        }),
      ).toHaveLength(1);

      await e2e.waitUntilConsuming();
      expect(await broker.consumers(QUEUES.settled)).toBe(1);
      const event = await e2e.producer.publishSettled({
        currency: 'USD',
        stake: '1',
        winAmount: '3.00',
      });
      await e2e.waitForScore(event.playerId, '3.000000');
      const ready = await e2e.http.get('/health/ready');
      expect(ready.status).toBe(200);
    });
  });

  describe('client errors in the HTTP API', () => {
    it.each([
      [
        'an unsupported charset',
        { 'Content-Type': 'application/json; charset=latin1' },
        '{}',
        415,
        'Unsupported charset',
      ],
      [
        'an unsupported content encoding',
        { 'Content-Type': 'application/json', 'Content-Encoding': 'compress' },
        '{}',
        415,
        'Unsupported content encoding',
      ],
      [
        'a body over the size limit',
        { 'Content-Type': 'application/json' },
        JSON.stringify({ padding: 'x'.repeat(200 * 1024) }),
        413,
        'Request body is too large',
      ],
    ])('answers %s with a client error, not 500', async (_case, headers, body, status, message) => {
      const unhandled = await metric('app_unhandled_errors_total', { source: 'http' });

      const response = await e2e.http
        .post('/api/v1/leaderboard')
        .set(headers)
        .set('X-Player-Id', uuid())
        .send(body);

      expect(response.status).toBe(status);
      expect(response.body).toMatchObject({ statusCode: status, message });
      expect(await metric('app_unhandled_errors_total', { source: 'http' })).toBe(unhandled);
      expect(e2e.logs.withMessage('Unhandled HTTP error')).toHaveLength(0);
    });

    it('answers malformed JSON with 400', async () => {
      // Ошибку разбора JSON (SyntaxError) Nest сам превращает в BadRequestException.
      const response = await e2e.http
        .post('/api/v1/leaderboard')
        .set('Content-Type', 'application/json')
        .send('{"broken":');

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ statusCode: 400, error: 'Bad Request' });
      expect(e2e.logs.withMessage('Unhandled HTTP error')).toHaveLength(0);
    });
  });
});
