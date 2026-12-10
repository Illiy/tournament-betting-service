import { ErrorCode } from '../../apps/api/src/common/exceptions/error-codes';
import {
  BET_EVENTS_EXCHANGE,
  DEAD_LETTER_QUEUES,
  HEADERS,
} from '../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import { BetEventProducer } from '../../apps/api/src/modules/events/producers/bet-event.producer';
import { BrokerProbe } from '../support/broker';
import {
  betStatusCounts,
  countRows,
  diagnostics,
  findBet,
  inboxEntry,
  ledgerEntries,
  resetDatabase,
  scoreLedgerMismatches,
} from '../support/database';
import { createE2eApp, type E2eApp } from '../support/e2e';
import { rollbackEvent, settledEvent, uuid } from '../support/events';
import { metricValue } from '../support/metrics';
import { createTestUser } from '../support/players';
import { eventually } from '../support/wait';

/**
 * §27.5, §29: порядок событий одной ставки через настоящий RabbitMQ.
 * Задержки retry в .env.test — 300, 600 и 900 мс: три повтора, затем DLQ.
 */
describe('Ordering of bet events through RabbitMQ', () => {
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

  /** Метрики обработки событий есть только у Worker-а. */
  async function workerMetric(name: string, labels: Record<string, string>): Promise<number> {
    return metricValue(await e2e.workerMetrics(), name, labels) ?? 0;
  }

  async function waitForMetric(
    name: string,
    labels: Record<string, string>,
    atLeast: number,
  ): Promise<void> {
    await eventually(
      async () => {
        const value = await workerMetric(name, labels);
        if (value < atLeast) {
          throw new Error(`${name} is ${value}, expected at least ${atLeast}`);
        }
      },
      { timeoutMs: 15_000 },
    );
  }

  /** Стадии диагностики события по порядку (запись best effort — ждём её). */
  async function waitForStages(eventId: string, expected: string[]): Promise<void> {
    await eventually(async () => {
      const stages = (await diagnostics(e2e.prisma, { eventId })).map((row) => row.stage);
      expect(stages).toEqual(expect.arrayContaining(expected));
    });
  }

  // (a) Rollback раньше settlement: ограниченный retry, затем оба события применены.
  it('retries a rollback that arrived before its settlement and applies both', async () => {
    const playerId = await createTestUser(e2e.prisma);
    const settled = settledEvent({ playerId, winAmount: '45.00' });
    const rollback = rollbackEvent(settled);
    const labels = { event_type: 'bet.rollback', error_code: ErrorCode.BET_NOT_FOUND };
    const retriesBefore = await workerMetric('bet_event_retry_total', labels);

    await e2e.producer.publish(rollback);
    await waitForMetric('bet_event_retry_total', labels, retriesBefore + 1);
    await e2e.producer.publish(settled);

    await eventually(async () => {
      await expect(findBet(e2e.prisma, settled.betId)).resolves.toMatchObject({
        status: 'ROLLED_BACK',
        betVersion: 2,
        scoreAwarded: '45.000000',
      });
    });
    await e2e.waitForScore(playerId, '0.000000');
    expect(await ledgerEntries(e2e.prisma, { betId: settled.betId })).toEqual([
      expect.objectContaining({ eventId: settled.eventId, type: 'CREDIT', amount: '45.000000' }),
      expect.objectContaining({ eventId: rollback.eventId, type: 'DEBIT', amount: '45.000000' }),
    ]);
    expect(await broker.deadLetterDepth()).toBe(0);
    await waitForStages(rollback.eventId, ['RETRY_SCHEDULED', 'PROCESSING_SUCCEEDED']);
  });

  // (b) Settlement задержан: rollback уходит на несколько повторов и всё равно применяется.
  it('keeps retrying the rollback while the settlement is delayed', async () => {
    const playerId = await createTestUser(e2e.prisma);
    const settled = settledEvent({ playerId, currency: 'EUR', winAmount: '100.00' });
    const rollback = rollbackEvent(settled);
    const labels = { event_type: 'bet.rollback', error_code: ErrorCode.BET_NOT_FOUND };
    const retriesBefore = await workerMetric('bet_event_retry_total', labels);

    await e2e.producer.publish(rollback);
    // Settlement публикуется только после второго повтора (300 + 600 мс), до исчерпания лимита.
    await waitForMetric('bet_event_retry_total', labels, retriesBefore + 2);
    await e2e.producer.publish(settled);

    // Нулевой счёт есть с регистрации: ждём применения обоих событий по статусу ставки.
    await eventually(async () => {
      await expect(findBet(e2e.prisma, settled.betId)).resolves.toMatchObject({
        status: 'ROLLED_BACK',
        scoreAwarded: '108.000000',
      });
    });
    await e2e.waitForScore(playerId, '0.000000');
    expect(await broker.deadLetterDepth()).toBe(0);
    await eventually(async () => {
      const retries = (await diagnostics(e2e.prisma, { eventId: rollback.eventId })).filter(
        (row) => row.stage === 'RETRY_SCHEDULED',
      );
      expect(retries.map((row) => row.attempt)).toEqual(expect.arrayContaining([1, 2]));
      expect(retries.every((row) => row.errorCode === ErrorCode.BET_NOT_FOUND)).toBe(true);
    });
  });

  // DEC-049: пачка пар settlement → rollback подряд, без ожидания обработки между ними. С prefetch
  // больше 1 отмены из такой пачки обрабатывались одновременно со своими settlement и сначала
  // уходили в повтор (BET_NOT_FOUND). Теперь prefetch только 1, а сообщения подписки
  // обрабатываются строго по одному: rollback каждой ставки доставляется после COMMIT её
  // settlement и применяется с первой попытки.
  it('applies a burst of 300 settlement and rollback pairs without retrying a rollback', async () => {
    const players: string[] = [];
    for (let index = 0; index < 30; index += 1) {
      players.push(await createTestUser(e2e.prisma));
    }
    const settlements = players.flatMap((playerId) =>
      Array.from({ length: 10 }, () => settledEvent({ playerId, winAmount: '25.50' })),
    );
    const betIds = settlements.map((event) => event.betId);
    const events = settlements.flatMap((settled) => [settled, rollbackEvent(settled)]);
    const notFound = { event_type: 'bet.rollback', error_code: ErrorCode.BET_NOT_FOUND };
    const retriesBefore = await workerMetric('bet_event_retry_total', notFound);

    // Все 600 сообщений — подряд на одном канале, подтверждения брокера ждём один раз в конце.
    await broker.publishMany(
      events.map((event) => ({
        exchange: BET_EVENTS_EXCHANGE,
        routingKey: event.eventType,
        payload: event,
        options: { messageId: event.eventId },
      })),
    );

    await eventually(
      async () => {
        expect(await betStatusCounts(e2e.prisma, betIds)).toEqual({ ROLLED_BACK: 300 });
      },
      { timeoutMs: 90_000, intervalMs: 250 },
    );
    // Повтор rollback считается до того, как его копия вернётся из retry-очереди: раз все ставки
    // уже отменены, повторов, которые ещё не попали в счётчик, нет.
    expect(await workerMetric('bet_event_retry_total', notFound)).toBe(retriesBefore);
    expect(await broker.retryDepth()).toBe(0);
    expect(await broker.deadLetterDepth()).toBe(0);
    for (const playerId of players) {
      expect(await e2e.scoreOf(playerId)).toBe('0.000000');
    }
    expect(await countRows(e2e.prisma, 'score_ledger')).toBe(600);
    expect(await scoreLedgerMismatches(e2e.prisma)).toEqual([]);
  }, 120_000);

  // (c) Строгий порядок: версия 2, опубликованная раньше версии 1, ждёт её.
  it('makes version 2 of the original format wait for version 1', async () => {
    const playerId = await createTestUser(e2e.prisma);
    const settled = settledEvent({ playerId, winAmount: '30.00' });
    const rollback = rollbackEvent(settled);

    // Исходный формат задания: eventId — AMQP messageId, betVersion — заголовок x-bet-version.
    const rollbackResult = await e2e.producer.publish(rollback, { format: 'original' });
    expect(rollbackResult.status).toBe('PUBLISH_ACCEPTED');
    await waitForStages(rollback.eventId, ['RETRY_SCHEDULED']);
    await e2e.producer.publish(settled, { format: 'original' });

    await eventually(async () => {
      await expect(findBet(e2e.prisma, settled.betId)).resolves.toMatchObject({
        status: 'ROLLED_BACK',
        betVersion: 2,
      });
    });
    await e2e.waitForScore(playerId, '0.000000');
    // Версии из заголовка, версии схемы у исходного формата нет.
    await expect(inboxEntry(e2e.prisma, settled.eventId)).resolves.toMatchObject({
      betVersion: 1,
      schemaVersion: null,
    });
    await expect(inboxEntry(e2e.prisma, rollback.eventId)).resolves.toMatchObject({
      betVersion: 2,
      schemaVersion: null,
    });
    expect(await broker.deadLetterDepth()).toBe(0);
  });

  it('makes a later version wait for the missing one, then judges it by the bet state', async () => {
    const playerId = await createTestUser(e2e.prisma);
    const settled = await e2e.producer.publishSettled({
      playerId,
      currency: 'USD',
      stake: '1.00',
      winAmount: '20.00',
    });
    await e2e.waitForScore(playerId, '20.000000');
    const third = rollbackEvent(settled, { betVersion: 3 });
    const second = rollbackEvent(settled);

    await e2e.producer.publish(third);
    await waitForStages(third.eventId, ['RETRY_SCHEDULED']);
    // Версия 3 не применена раньше версии 2: она ждала в retry-очереди.
    expect(await e2e.scoreOf(playerId)).toBe('20.000000');
    await e2e.producer.publish(second);
    await e2e.waitForScore(playerId, '0.000000');

    // После версии 2 версия 3 — следующая, но ROLLED_BACK → rollback не допускается: конфликт.
    const [letter] = await broker.takeDeadLetters(1, 15_000, 'rollback');
    expect(letter?.messageId).toBe(third.eventId);
    expect(letter?.headers).toMatchObject({
      [HEADERS.errorCode]: ErrorCode.INVALID_STATE_TRANSITION,
      [HEADERS.errorCategory]: 'BUSINESS_CONFLICT',
    });
    expect(await ledgerEntries(e2e.prisma, { betId: settled.betId })).toHaveLength(2);
  });

  // (d) Пропуск версии не заполнился: повторы исчерпаны — DLQ с кодом ошибки.
  it('parks a version gap that is never filled in the DLQ after the limited retries', async () => {
    const playerId = await createTestUser(e2e.prisma);
    const settled = await e2e.producer.publishSettled({
      playerId,
      currency: 'USD',
      stake: '1.00',
      winAmount: '15.00',
    });
    await e2e.waitForScore(playerId, '15.000000');
    const labels = { event_type: 'bet.rollback', error_code: ErrorCode.BET_VERSION_GAP };
    const retriesBefore = await workerMetric('bet_event_retry_total', labels);
    const deadBefore = await workerMetric('bet_event_dlq_total', labels);
    const gap = rollbackEvent(settled, { betVersion: 3 });

    await e2e.producer.publish(gap, { correlationId: 'gap-chain' });

    const [letter] = await broker.takeDeadLetters(1, 20_000);
    expect(letter).toMatchObject({
      queue: DEAD_LETTER_QUEUES.rollback,
      messageId: gap.eventId,
      correlationId: 'gap-chain',
    });
    expect(letter?.headers).toMatchObject({
      [HEADERS.errorCode]: ErrorCode.BET_VERSION_GAP,
      [HEADERS.errorCategory]: 'RETRYABLE',
      [HEADERS.retryAttempt]: 3,
      [HEADERS.originalRoutingKey]: 'bet.rollback',
      [HEADERS.eventId]: gap.eventId,
      [HEADERS.lastErrorCode]: ErrorCode.BET_VERSION_GAP,
    });
    expect(JSON.parse(letter?.body ?? '{}')).toEqual(gap);
    // Счётчик DLQ растёт после подтверждения копии брокером: ждём его, а не читаем сразу.
    await waitForMetric('bet_event_dlq_total', labels, deadBefore + 1);
    expect(await workerMetric('bet_event_retry_total', labels)).toBe(retriesBefore + 3);
    expect(await workerMetric('bet_event_dlq_total', labels)).toBe(deadBefore + 1);
    // Ставка и счёт не изменились, событие не зарегистрировано в inbox.
    await expect(findBet(e2e.prisma, settled.betId)).resolves.toMatchObject({
      status: 'SETTLED',
      betVersion: 1,
    });
    expect(await e2e.scoreOf(playerId)).toBe('15.000000');
    await expect(inboxEntry(e2e.prisma, gap.eventId)).resolves.toBeNull();
    await eventually(async () => {
      const rows = await diagnostics(e2e.prisma, { eventId: gap.eventId });
      expect(
        rows.filter((row) => row.stage === 'RETRY_SCHEDULED').map((row) => row.attempt),
      ).toEqual([1, 2, 3]);
      expect(rows.filter((row) => row.stage === 'DEAD_LETTERED')).toEqual([
        expect.objectContaining({ errorCode: ErrorCode.BET_VERSION_GAP, attempt: 3 }),
      ]);
    });
  });

  // (e) Неизвестный игрок — постоянная ошибка: в DLQ сразу, без повторов.
  it('sends a settlement of an unknown player to the DLQ at once', async () => {
    const event = settledEvent({ playerId: uuid() });
    const labels = { event_type: 'bet.settled', error_code: ErrorCode.PLAYER_NOT_FOUND };
    const retriesBefore = await workerMetric('bet_event_retry_total', labels);

    await e2e.producer.publish(event);

    const [letter] = await broker.takeDeadLetters(1);
    expect(letter).toMatchObject({ queue: DEAD_LETTER_QUEUES.settled, messageId: event.eventId });
    expect(letter?.headers).toMatchObject({
      [HEADERS.errorCode]: ErrorCode.PLAYER_NOT_FOUND,
      [HEADERS.errorCategory]: 'PERMANENT',
      [HEADERS.retryAttempt]: 0,
    });
    expect(await workerMetric('bet_event_retry_total', labels)).toBe(retriesBefore);
    expect(await broker.retryDepth()).toBe(0);
    // Пользователь не создан, ставки нет.
    await expect(findBet(e2e.prisma, event.betId)).resolves.toBeNull();
    expect(await e2e.scoreOf(event.playerId)).toBeNull();
  });

  it('sends an event of an unsupported schema version to the DLQ at once', async () => {
    const playerId = await createTestUser(e2e.prisma);
    const event = { ...settledEvent({ playerId }), schemaVersion: 2 };

    await e2e.producer.publishRaw('bet.settled', event);

    const [letter] = await broker.takeDeadLetters(1);
    expect(letter?.headers).toMatchObject({
      [HEADERS.errorCode]: ErrorCode.UNSUPPORTED_SCHEMA_VERSION,
      [HEADERS.errorCategory]: 'PERMANENT',
    });
    expect(await e2e.scoreOf(playerId)).toBe('0.000000');
  });

  it('rejects a reused eventId with other content to the DLQ and keeps the first effect', async () => {
    const playerId = await createTestUser(e2e.prisma);
    const original = await e2e.producer.publishSettled({
      playerId,
      currency: 'USD',
      stake: '1.00',
      winAmount: '12.00',
    });
    await e2e.waitForScore(playerId, '12.000000');

    await e2e.producer.publish(
      BetEventProducer.settled({ ...original, winAmount: '999.00', betId: uuid() }),
    );

    const [letter] = await broker.takeDeadLetters(1);
    expect(letter?.headers).toMatchObject({
      [HEADERS.errorCode]: ErrorCode.EVENT_ID_CONFLICT,
      [HEADERS.errorCategory]: 'PERMANENT',
    });
    expect(await e2e.scoreOf(playerId)).toBe('12.000000');
  });
});
