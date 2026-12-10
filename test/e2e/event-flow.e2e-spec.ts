import { ErrorCode } from '../../apps/api/src/common/exceptions/error-codes';
import { HEADERS } from '../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import { BrokerProbe } from '../support/broker';
import { findBet, ledgerEntries, resetDatabase } from '../support/database';
import { createE2eApp, type E2eApp } from '../support/e2e';
import { registerPlayersOf, rollbackEvent, settledEvent } from '../support/events';
import { accessTokenFor } from '../support/iam';
import { metricValue } from '../support/metrics';
import { createTestUser } from '../support/players';
import { eventually } from '../support/wait';

/**
 * §12.3 и §12.4: полный поток Producer → RabbitMQ → Consumer → PostgreSQL → Leaderboard API.
 * События публикует Producer сервиса в exchange bet.events, результат читается через HTTP API.
 */
describe('Event flow through RabbitMQ to the Leaderboard API', () => {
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
  });

  /** Метрики обработки событий — у Worker-а. */
  async function metric(name: string, labels: Record<string, string>): Promise<number> {
    return metricValue(await e2e.workerMetrics(), name, labels) ?? 0;
  }

  /** Ждёт, пока счётчик вырастет на `delta` относительно значения до действия. */
  async function waitForIncrease(
    name: string,
    labels: Record<string, string>,
    before: number,
    delta = 1,
  ): Promise<void> {
    await eventually(async () => {
      const value = await metric(name, labels);
      if (value < before + delta) {
        throw new Error(`${name} is ${value}, expected at least ${before + delta}`);
      }
    });
  }

  describe('settlement', () => {
    it('awards 1 point per 1 USD and shows it in the API', async () => {
      const playerId = await createTestUser(e2e.prisma);
      const event = await e2e.producer.publishSettled({
        playerId,
        currency: 'USD',
        stake: '50.00',
        winAmount: '120.50',
      });

      await e2e.waitForScore(event.playerId, '120.500000');
      await expect(e2e.leaderboard(await accessTokenFor(e2e.api, playerId))).resolves.toEqual({
        top: [{ rank: 1, playerId: event.playerId, score: '120.500000' }],
        currentPlayer: { playerId: event.playerId, rank: 1, score: '120.500000' },
      });
    });

    it.each([
      ['EUR', '100.00', '1.0800000000', '108.000000'],
      ['THB', '1000.00', '0.0310000000', '31.000000'],
    ])('applies the configured %s rate', async (currency, winAmount, rate, score) => {
      const playerId = await createTestUser(e2e.prisma);
      const event = await e2e.producer.publishSettled({
        playerId,
        currency,
        stake: '10.00',
        winAmount,
      });

      await e2e.waitForScore(event.playerId, score);
      await expect(findBet(e2e.prisma, event.betId)).resolves.toMatchObject({
        status: 'SETTLED',
        exchangeRateUsd: rate,
        scoreAwarded: score,
      });
    });

    it('does not award a repeated eventId twice', async () => {
      const labels = { event_type: 'bet.settled' };
      const duplicatesBefore = await metric('bet_events_duplicate_total', labels);
      const event = settledEvent({ winAmount: '25.50' });
      await registerPlayersOf(e2e.prisma, event);

      await e2e.producer.publish(event);
      await e2e.producer.publish(event);

      await waitForIncrease('bet_events_duplicate_total', labels, duplicatesBefore);
      await e2e.waitForScore(event.playerId, '25.500000');
      expect(await ledgerEntries(e2e.prisma, { betId: event.betId })).toHaveLength(1);
    });

    it('treats a different eventId for a settled bet as a conflict without a second award', async () => {
      const first = await e2e.producer.publishSettled({
        playerId: await createTestUser(e2e.prisma),
        currency: 'USD',
        stake: '10.00',
        winAmount: '25.50',
      });
      await e2e.waitForScore(first.playerId, '25.500000');

      const second = await e2e.producer.publishSettled({
        betId: first.betId,
        playerId: first.playerId,
        betVersion: 2,
        currency: 'USD',
        stake: '10.00',
        winAmount: '99.00',
      });

      const [letter] = await broker.takeDeadLetters(1);
      expect(letter?.messageId).toBe(second.eventId);
      expect(letter?.headers['x-error-category']).toBe('BUSINESS_CONFLICT');
      expect(await e2e.scoreOf(first.playerId)).toBe('25.500000');
      expect(
        await metric('bet_events_failed_total', {
          event_type: 'bet.settled',
          error_code: ErrorCode.INVALID_STATE_TRANSITION,
        }),
      ).toBeGreaterThanOrEqual(1);
    });

    it('awards a bet once when two settlements arrive in parallel', async () => {
      const event = settledEvent({ winAmount: '40.00' });
      const competitor = settledEvent({
        betId: event.betId,
        playerId: event.playerId,
        winAmount: '70.00',
      });
      await registerPlayersOf(e2e.prisma, event);

      await Promise.all([
        e2e.producer.publish(event),
        e2e.producer.publish(event),
        e2e.producer.publish(competitor),
      ]);

      // Один settlement применён, повтор того же eventId — дубликат, другой eventId с той же
      // версией — конфликт версий (BET_VERSION_CONFLICT), и он уходит в DLQ.
      const [letter] = await broker.takeDeadLetters(1);
      expect(letter?.headers['x-error-code']).toBe(ErrorCode.BET_VERSION_CONFLICT);
      const score = await e2e.scoreOf(event.playerId);
      const bet = await findBet(e2e.prisma, event.betId);
      expect(score).toBe(bet?.scoreAwarded);
      expect(['40.000000', '70.000000']).toContain(score);
      expect(await ledgerEntries(e2e.prisma, { betId: event.betId })).toHaveLength(1);
      expect(JSON.parse(letter?.body ?? '{}')).toMatchObject({ betId: event.betId });
    });

    it('adds up two different wins of one player', async () => {
      const playerId = await createTestUser(e2e.prisma);
      await e2e.producer.publishSettled({
        playerId,
        currency: 'USD',
        stake: '1',
        winAmount: '25.50',
      });
      await e2e.producer.publishSettled({ playerId, currency: 'EUR', stake: '1', winAmount: '50' });

      await e2e.waitForScore(playerId, '79.500000');
    });
  });

  describe('rollback', () => {
    it('debits the original award and the API shows the new score', async () => {
      const playerId = await createTestUser(e2e.prisma);
      const kept = await e2e.producer.publishSettled({
        playerId,
        currency: 'USD',
        stake: '1',
        winAmount: '10.00',
      });
      const cancelled = await e2e.producer.publishSettled({
        playerId,
        currency: 'EUR',
        stake: '1',
        winAmount: '100.00',
      });
      await e2e.waitForScore(playerId, '118.000000');

      await e2e.producer.publishRollback({ betId: cancelled.betId, playerId });

      await e2e.waitForScore(playerId, '10.000000');
      await expect(findBet(e2e.prisma, cancelled.betId)).resolves.toMatchObject({
        status: 'ROLLED_BACK',
      });
      await expect(findBet(e2e.prisma, kept.betId)).resolves.toMatchObject({ status: 'SETTLED' });
    });

    it('does not debit a repeated rollback eventId twice', async () => {
      const labels = { event_type: 'bet.rollback' };
      const settled = await e2e.producer.publishSettled({
        playerId: await createTestUser(e2e.prisma),
        currency: 'USD',
        stake: '1',
        winAmount: '30.00',
      });
      await e2e.waitForScore(settled.playerId, '30.000000');
      const duplicatesBefore = await metric('bet_events_duplicate_total', labels);
      const rollback = rollbackEvent(settled);

      await e2e.producer.publish(rollback);
      await e2e.producer.publish(rollback);

      await waitForIncrease('bet_events_duplicate_total', labels, duplicatesBefore);
      await e2e.waitForScore(settled.playerId, '0.000000');
      expect(await ledgerEntries(e2e.prisma, { betId: settled.betId })).toHaveLength(2);
    });

    it('does not debit a rollback with a new eventId twice and sends the conflict to the DLQ', async () => {
      const settled = await e2e.producer.publishSettled({
        playerId: await createTestUser(e2e.prisma),
        currency: 'USD',
        stake: '1',
        winAmount: '30.00',
      });
      await e2e.waitForScore(settled.playerId, '30.000000');
      await e2e.producer.publishRollback({ betId: settled.betId, playerId: settled.playerId });
      await e2e.waitForScore(settled.playerId, '0.000000');

      const repeated = await e2e.producer.publishRollback({
        betId: settled.betId,
        playerId: settled.playerId,
        betVersion: 3,
      });

      const [letter] = await broker.takeDeadLetters(1);
      expect(letter?.messageId).toBe(repeated.eventId);
      expect(await e2e.scoreOf(settled.playerId)).toBe('0.000000');
      expect(await ledgerEntries(e2e.prisma, { betId: settled.betId })).toHaveLength(2);
    });

    it('does not lose a rollback of a not yet settled bet: it is retried until the settlement arrives', async () => {
      const labels = { event_type: 'bet.rollback', error_code: ErrorCode.BET_NOT_FOUND };
      const retriesBefore = await metric('bet_event_retry_total', labels);
      const settled = settledEvent({ winAmount: '45.00' });
      await registerPlayersOf(e2e.prisma, settled);

      await e2e.producer.publish(rollbackEvent(settled));
      await waitForIncrease('bet_event_retry_total', labels, retriesBefore);
      await e2e.producer.publish(settled);

      await eventually(async () => {
        await expect(findBet(e2e.prisma, settled.betId)).resolves.toMatchObject({
          status: 'ROLLED_BACK',
        });
      });
      await e2e.waitForScore(settled.playerId, '0.000000');
      expect(await broker.deadLetterDepth()).toBe(0);
    });

    it('parks a rollback of a bet that never settles in the DLQ after the limited retries', async () => {
      const rollback = await e2e.producer.publishRollback({
        betId: settledEvent().betId,
        playerId: await createTestUser(e2e.prisma),
      });

      // RABBITMQ_RETRY_DELAYS_MS=300,600,900 в .env.test: три повтора, затем DLQ.
      const [letter] = await broker.takeDeadLetters(1, 20_000);

      expect(letter?.messageId).toBe(rollback.eventId);
      expect(letter?.queue).toBe('bet.rollback.dlq');
      expect(letter?.headers[HEADERS.retryAttempt]).toBe(3);
      expect(letter?.headers[HEADERS.lastErrorCode]).toBe(ErrorCode.BET_NOT_FOUND);
      expect(letter?.headers[HEADERS.errorCode]).toBe(ErrorCode.BET_NOT_FOUND);
      expect(letter?.headers[HEADERS.errorCategory]).toBe('RETRYABLE');
      expect(JSON.parse(letter?.body ?? '{}')).toEqual(rollback);
    });
  });

  describe('invalid events', () => {
    it('rejects an unknown currency to the DLQ', async () => {
      // Игрок зарегистрирован: иначе событие отклонилось бы раньше, как PLAYER_NOT_FOUND.
      // Валюту отклоняет snapshot курсов на settledAt — в нём нет GBP (§28.3).
      const event = settledEvent({ currency: 'GBP' });
      await registerPlayersOf(e2e.prisma, event);
      await e2e.producer.publish(event);

      const [letter] = await broker.takeDeadLetters(1);

      expect(letter?.messageId).toBe(event.eventId);
      expect(letter?.headers['x-error-code']).toBe(ErrorCode.UNSUPPORTED_CURRENCY);
      expect(await findBet(e2e.prisma, event.betId)).toBeNull();
      // Зарегистрированный игрок в рейтинге с нулём (DEC-045): счёт не изменился.
      expect(await e2e.scoreOf(event.playerId)).toBe('0.000000');
    });

    it.each([
      ['a negative amount', '-5.00'],
      ['a number instead of a string', 25.5],
      ['too many fraction digits', '1.123456789'],
    ])('rejects %s to the DLQ', async (_case, winAmount) => {
      const event = { ...settledEvent(), winAmount };
      await e2e.producer.publishRaw('bet.settled', event, { eventId: event.eventId });

      const [letter] = await broker.takeDeadLetters(1);

      expect(letter?.messageId).toBe(event.eventId);
      expect(await findBet(e2e.prisma, event.betId)).toBeNull();
    });

    it('rejects malformed JSON to the DLQ', async () => {
      await e2e.rabbitmq.publishEvent('bet.settled', Buffer.from('{"eventId":'), {
        messageId: 'malformed-1',
        contentType: 'application/json',
      });

      const [letter] = await broker.takeDeadLetters(1);

      expect(letter).toMatchObject({ messageId: 'malformed-1', body: '{"eventId":' });
    });
  });
});
