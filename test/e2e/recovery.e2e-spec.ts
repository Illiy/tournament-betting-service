import { ErrorCode } from '../../src/common/exceptions/error-codes';
import {
  BET_EVENTS_DEAD_LETTER_QUEUE,
  HEADERS,
  QUEUES,
} from '../../src/infrastructure/rabbitmq/rabbitmq.constants';
import { DeadLetterRedriveService } from '../../src/modules/events/dead-letter-redrive.service';
import { BrokerProbe } from '../support/broker';
import { findBet, resetDatabase } from '../support/database';
import { createE2eApp, type E2eApp } from '../support/e2e';
import { rollbackEvent, settledEvent } from '../support/events';
import { metricValue } from '../support/metrics';
import { eventually } from '../support/wait';

const RATES_WITH_GBP = 'USD:1,EUR:1.08,THB:0.031,BTC:95000,GBP:1.25';

/**
 * Восстановление после сбоев на реальных RabbitMQ и PostgreSQL: возврат событий из DLQ
 * командой dlq:redrive (DEC-041) и повтор события, транзакция которого не дождалась
 * блокировки (lock_timeout, DEC-036). Каждый тест поднимает свои экземпляры приложения.
 */
describe('Recovery', () => {
  let broker: BrokerProbe;

  beforeAll(async () => {
    broker = await BrokerProbe.open();
  });

  afterAll(async () => {
    await broker?.close();
  });

  beforeEach(async () => {
    await broker.purgeAll();
  });

  async function withApp<T>(
    env: Record<string, string>,
    run: (app: E2eApp) => Promise<T>,
  ): Promise<T> {
    const app = await createE2eApp({ env });
    try {
      return await run(app);
    } finally {
      await app.close();
    }
  }

  async function metric(app: E2eApp, name: string, labels: Record<string, string> = {}) {
    return metricValue(await app.metrics(), name, labels) ?? 0;
  }

  async function waitForDepth(queue: string, depth: number): Promise<void> {
    await eventually(async () => {
      expect(await broker.depth(queue)).toBe(depth);
    });
  }

  describe('DLQ redrive', () => {
    it('shows and then returns an event once the configuration is fixed', async () => {
      const event = settledEvent({ currency: 'GBP', winAmount: '10.00' });

      // Курса GBP нет в конфигурации: событие отклоняется в DLQ.
      await withApp({}, async (app) => {
        await resetDatabase(app.prisma);
        await app.producer.publish(event);
        await waitForDepth(BET_EVENTS_DEAD_LETTER_QUEUE, 1);
      });

      await withApp({ CURRENCY_RATES_USD: RATES_WITH_GBP }, async (app) => {
        const redrive = app.app.get(DeadLetterRedriveService);

        const preview = await redrive.redrive({ limit: 10, scanLimit: 100, dryRun: true });

        expect(preview).toMatchObject({ dryRun: true, scanned: 1, wouldRedrive: 1, redriven: 0 });
        expect(preview.items).toEqual([
          {
            messageId: event.eventId,
            queue: QUEUES.settled,
            routingKey: 'bet.settled',
            redriveCount: 0,
            action: 'would_redrive',
          },
        ]);
        await waitForDepth(BET_EVENTS_DEAD_LETTER_QUEUE, 1);

        const report = await redrive.redrive({ limit: 10, scanLimit: 100, dryRun: false });

        expect(report).toMatchObject({ dryRun: false, scanned: 1, redriven: 1 });
        await app.waitForScore(event.playerId, '12.500000');
        expect(await broker.depth(BET_EVENTS_DEAD_LETTER_QUEUE)).toBe(0);
        expect(
          app.logs.withMessage('DLQ message returned to its queue', {
            messageId: event.eventId,
            redriveCount: 1,
          }),
        ).toHaveLength(1);
      });
    });

    it('returns only the events with the chosen error code, with a fresh retry budget', async () => {
      await withApp({}, async (app) => {
        await resetDatabase(app.prisma);
        const settled = settledEvent({ winAmount: '45.00' });
        const rollback = rollbackEvent(settled);
        const invalid = settledEvent({ currency: 'GBP' });

        // Rollback неизвестной ставки исчерпывает повторы; событие с неизвестной валютой
        // отклоняется сразу — без кода ошибки в заголовках.
        await app.producer.publish(rollback);
        await app.producer.publish(invalid);
        await waitForDepth(BET_EVENTS_DEAD_LETTER_QUEUE, 2);
        await app.producer.publish(settled);
        await app.waitForScore(settled.playerId, '45.000000');

        const redrive = app.app.get(DeadLetterRedriveService);
        const report = await redrive.redrive({
          limit: 10,
          scanLimit: 100,
          errorCode: ErrorCode.BET_NOT_FOUND,
          dryRun: false,
        });

        expect(report).toMatchObject({ scanned: 2, redriven: 1, skipped: 1 });
        expect(report.items).toEqual(
          expect.arrayContaining([
            {
              messageId: rollback.eventId,
              // Исходная очередь — из x-death: x-first-death-queue указывает на retry-очередь.
              queue: QUEUES.rollback,
              routingKey: 'bet.rollback',
              lastErrorCode: ErrorCode.BET_NOT_FOUND,
              retryAttempt: 3,
              redriveCount: 0,
              action: 'redriven',
            },
            {
              messageId: invalid.eventId,
              queue: QUEUES.settled,
              routingKey: 'bet.settled',
              redriveCount: 0,
              action: 'skipped',
            },
          ]),
        );
        await app.waitForScore(settled.playerId, '0.000000');
        await expect(findBet(app.prisma, settled.betId)).resolves.toMatchObject({
          status: 'ROLLED_BACK',
        });
        // В DLQ осталось только событие, которое под фильтр не подошло.
        const [left] = await broker.takeDeadLetters(1);
        expect(left?.messageId).toBe(invalid.eventId);
        expect(left?.headers[HEADERS.redriveCount]).toBeUndefined();
      });
    });
  });

  it('retries an event whose transaction did not get a row lock in time', async () => {
    await withApp({ DATABASE_LOCK_TIMEOUT_MS: '300' }, async (app) => {
      await resetDatabase(app.prisma);
      const first = await app.producer.publishSettled({
        currency: 'USD',
        stake: '1',
        winAmount: '10.00',
      });
      await app.waitForScore(first.playerId, '10.000000');
      const labels = { event_type: 'bet.settled', error_code: ErrorCode.DATABASE_TIMEOUT };
      const retries = await metric(app, 'bet_event_retry_total', labels);

      // Другая транзакция держит строку player_scores игрока.
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markLocked!: () => void;
      const locked = new Promise<void>((resolve) => {
        markLocked = resolve;
      });
      const holder = app.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM player_scores WHERE player_id = ${first.playerId}::uuid FOR UPDATE`;
          markLocked();
          await released;
        },
        { timeout: 20_000 },
      );
      try {
        await locked;
        await app.producer.publishSettled({
          currency: 'USD',
          stake: '1',
          winAmount: '5.00',
          playerId: first.playerId,
        });
        await eventually(async () => {
          expect(await metric(app, 'bet_event_retry_total', labels)).toBeGreaterThan(retries);
        });
        // Таймаут — не недоступность базы: consumers не встают на паузу.
        expect(await metric(app, 'app_consumers_paused', { reason: 'database' })).toBe(0);
      } finally {
        release();
        await holder;
      }

      await app.waitForScore(first.playerId, '15.000000');
      expect(await broker.depth(BET_EVENTS_DEAD_LETTER_QUEUE)).toBe(0);
    });
  });
});
