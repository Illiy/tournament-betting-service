import { ErrorCode } from '../../apps/api/src/common/exceptions/error-codes';
import {
  DEAD_LETTER_QUEUES,
  HEADERS,
} from '../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import {
  DeadLetterRedriveService,
  DLQ_REPLAY_AUDIT_ACTION,
} from '../../apps/api/src/modules/events/dead-letter-redrive.service';
import { BrokerProbe } from '../support/broker';
import { auditEntries, findBet, resetDatabase } from '../support/database';
import { createE2eApp, type E2eApp, type E2eOptions } from '../support/e2e';
import { registerPlayersOf, rollbackEvent, settledEvent } from '../support/events';
import { metricValue } from '../support/metrics';
import { createTestUser } from '../support/players';
import { removeTestRateSnapshots } from '../support/rate-snapshots';
import { eventually } from '../support/wait';

/**
 * Курсы и точность валют с GBP. Новая версия курсов действует с более позднего момента, чем
 * версия из .env.test (2020-01-01): Worker не стартует с другими курсами при том же
 * effective_from (§28.2). Момент — в прошлом, поэтому версия применяется к новым событиям.
 */
const GBP_WORKER_ENV: Readonly<Record<string, string>> = {
  CURRENCY_RATES_USD: 'USD:1,EUR:1.08,THB:0.031,BTC:95000,GBP:1.25',
  CURRENCY_SCALES: 'USD:2,EUR:2,THB:2,BTC:8,GBP:2',
  CURRENCY_RATES_EFFECTIVE_FROM: '2021-01-01T00:00:00.000Z',
};

/** Реальный replay требует оператора и причину (§29.4): они попадают в admin_audit_log. */
const OPERATOR = { actor: 'e2e-operator', reason: 'GBP rate added to the configuration' };

/**
 * Восстановление после сбоев на реальных RabbitMQ и PostgreSQL: возврат событий из DLQ
 * (§29.4: dry-run по умолчанию, реальный replay — с оператором и причиной, запись в аудит)
 * и повтор события, транзакция которого не дождалась блокировки (lock_timeout, DEC-036).
 * Каждый тест поднимает свои экземпляры приложения.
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

  async function withApp<T>(options: E2eOptions, run: (app: E2eApp) => Promise<T>): Promise<T> {
    const app = await createE2eApp(options);
    try {
      return await run(app);
    } finally {
      await app.close();
    }
  }

  /** Метрики обработки событий и consumer-а — у Worker-а. */
  async function metric(app: E2eApp, name: string, labels: Record<string, string> = {}) {
    return metricValue(await app.workerMetrics(), name, labels) ?? 0;
  }

  async function waitForDeadLetters(depth: number): Promise<void> {
    await eventually(async () => {
      expect(await broker.deadLetterDepth()).toBe(depth);
    });
  }

  describe('DLQ replay', () => {
    it('shows an event in a dry run by default and returns it once the configuration is fixed', async () => {
      const event = settledEvent({ currency: 'GBP', winAmount: '10.00' });

      // В snapshot курсов на settledAt события нет GBP: settlement отклоняет его в DLQ сразу.
      await withApp({}, async (app) => {
        await resetDatabase(app.prisma);
        await registerPlayersOf(app.prisma, event);
        await app.producer.publish(event);
        await waitForDeadLetters(1);
      });

      await withApp({ workerEnv: { ...GBP_WORKER_ENV } }, async (app) => {
        try {
          const redrive = app.api.get(DeadLetterRedriveService);

          // Без dryRun: false — только просмотр, сообщение остаётся в DLQ.
          const preview = await redrive.redrive({ limit: 10, scanLimit: 100 });

          expect(preview).toMatchObject({
            dryRun: true,
            scanned: 1,
            wouldRedrive: 1,
            redriven: 0,
          });
          expect(preview.items).toEqual([
            expect.objectContaining({
              queue: DEAD_LETTER_QUEUES.settled,
              eventId: event.eventId,
              messageId: event.eventId,
              routingKey: 'bet.settled',
              errorCode: ErrorCode.UNSUPPORTED_CURRENCY,
              errorCategory: 'PERMANENT',
              redriveCount: 0,
              action: 'would_redrive',
            }),
          ]);
          await waitForDeadLetters(1);
          expect(await auditEntries(app.prisma, DLQ_REPLAY_AUDIT_ACTION)).toEqual([]);

          const report = await redrive.redrive({
            limit: 10,
            scanLimit: 100,
            dryRun: false,
            authorization: OPERATOR,
          });

          expect(report).toMatchObject({ dryRun: false, scanned: 1, redriven: 1 });
          await eventually(async () => {
            await expect(findBet(app.prisma, event.betId)).resolves.toMatchObject({
              status: 'SETTLED',
              scoreAwarded: '12.500000',
            });
          });
          expect(await app.scoreOf(event.playerId)).toBe('12.500000');
          expect(await broker.deadLetterDepth()).toBe(0);
          expect(
            app.logs.withMessage('DLQ message returned to bet.events', {
              eventId: event.eventId,
              redriveCount: 1,
            }),
          ).toHaveLength(1);
          expect(await auditEntries(app.prisma, DLQ_REPLAY_AUDIT_ACTION)).toEqual([
            expect.objectContaining({ actor: OPERATOR.actor, reason: OPERATOR.reason }),
          ]);
        } finally {
          // Версия курсов с GBP не должна достаться следующим тестам.
          await removeTestRateSnapshots(app.prisma);
        }
      });
    });

    it('returns only the events with the chosen error code, with a fresh retry budget', async () => {
      await withApp({}, async (app) => {
        await resetDatabase(app.prisma);
        const settled = settledEvent({ winAmount: '45.00' });
        const rollback = rollbackEvent(settled);
        const invalid = settledEvent({ currency: 'GBP' });
        await registerPlayersOf(app.prisma, settled, invalid);

        // Rollback неизвестной ставки исчерпывает повторы (BET_NOT_FOUND); событие с валютой,
        // которой нет в snapshot курсов на его settledAt, отклоняется сразу (UNSUPPORTED_CURRENCY).
        await app.producer.publish(rollback);
        await app.producer.publish(invalid);
        await waitForDeadLetters(2);
        await app.producer.publish(settled);
        await eventually(async () => {
          await expect(findBet(app.prisma, settled.betId)).resolves.toMatchObject({
            status: 'SETTLED',
          });
        });
        await app.waitForScore(settled.playerId, '45.000000');

        const redrive = app.api.get(DeadLetterRedriveService);
        const report = await redrive.redrive({
          limit: 10,
          scanLimit: 100,
          errorCode: ErrorCode.BET_NOT_FOUND,
          dryRun: false,
          authorization: { actor: 'e2e-operator', reason: 'Settlement arrived late' },
        });

        expect(report).toMatchObject({ scanned: 2, redriven: 1, skipped: 1 });
        expect(report.items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              queue: DEAD_LETTER_QUEUES.rollback,
              eventId: rollback.eventId,
              routingKey: 'bet.rollback',
              errorCode: ErrorCode.BET_NOT_FOUND,
              retryAttempt: 3,
              redriveCount: 0,
              action: 'redriven',
            }),
            expect.objectContaining({
              queue: DEAD_LETTER_QUEUES.settled,
              eventId: invalid.eventId,
              routingKey: 'bet.settled',
              errorCode: ErrorCode.UNSUPPORTED_CURRENCY,
              redriveCount: 0,
              action: 'skipped',
            }),
          ]),
        );
        await eventually(async () => {
          await expect(findBet(app.prisma, settled.betId)).resolves.toMatchObject({
            status: 'ROLLED_BACK',
            betVersion: 2,
          });
        });
        expect(await app.scoreOf(settled.playerId)).toBe('0.000000');
        // В DLQ осталось только событие, которое под фильтр не подошло, без отметки возврата.
        const [left] = await broker.takeDeadLetters(1);
        expect(left?.queue).toBe(DEAD_LETTER_QUEUES.settled);
        expect(left?.messageId).toBe(invalid.eventId);
        expect(left?.headers[HEADERS.redriveCount]).toBeUndefined();
      });
    });

    it('returns an event that fails again only once per run', async () => {
      await withApp({}, async (app) => {
        await resetDatabase(app.prisma);
        const invalid = settledEvent({ currency: 'GBP' });
        await registerPlayersOf(app.prisma, invalid);
        await app.producer.publish(invalid);
        await waitForDeadLetters(1);

        // Курсы не исправлены: Worker сразу снова отклоняет событие и кладёт новую копию в
        // конец DLQ, пока команда ещё работает. Эту копию команда в том же запуске не берёт.
        const report = await app.api.get(DeadLetterRedriveService).redrive({
          limit: 100,
          scanLimit: 1000,
          dryRun: false,
          authorization: { actor: 'e2e-operator', reason: 'Replay before the fix' },
        });

        expect(report).toMatchObject({ scanned: 1, redriven: 1 });
        await waitForDeadLetters(1);
        const [back] = await broker.takeDeadLetters(1);
        expect(back?.messageId).toBe(invalid.eventId);
        expect(back?.headers[HEADERS.redriveCount]).toBe(1);
      });
    });
  });

  it('retries an event whose transaction did not get a row lock in time', async () => {
    await withApp({ env: { DATABASE_LOCK_TIMEOUT_MS: '300' } }, async (app) => {
      await resetDatabase(app.prisma);
      const first = await app.producer.publishSettled({
        playerId: await createTestUser(app.prisma),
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
      expect(await broker.deadLetterDepth()).toBe(0);
    });
  });
});
