import { ErrorCode } from '../../apps/api/src/common/exceptions/error-codes';
import { sqlStateOf } from '../../apps/api/src/infrastructure/database/database-errors';
import { BetsRepository } from '../../apps/api/src/modules/bets/bets.repository';
import {
  countRows,
  findBet,
  ledgerEntries,
  playerScore,
  resetDatabase,
  scoreLedgerMismatches,
  waitForBlockedSessions,
} from '../support/database';
import { registerPlayersOf, rollbackEvent, settledEvent } from '../support/events';
import { lockTaken, PausingBetsRepository } from '../support/failpoints';
import { metricValue } from '../support/metrics';
import {
  createIntegrationContext,
  failureOf,
  type IntegrationContext,
  withIntegrationContext,
} from '../support/integration';
import { createTestUser } from '../support/players';
import { barrier } from '../support/wait';

/**
 * §12.2 и §21.6: параллельная обработка одной ставки, параллельные начисления одному
 * игроку и ограниченный повтор транзакции при deadlock/serialization failure.
 */
describe('Concurrent processing on PostgreSQL', () => {
  let ctx: IntegrationContext;

  beforeAll(async () => {
    ctx = await createIntegrationContext();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
  });

  afterEach(async () => {
    await expect(scoreLedgerMismatches(ctx.prisma)).resolves.toEqual([]);
  });

  describe('one bet', () => {
    it('applies parallel deliveries of the same event exactly once', async () => {
      const event = settledEvent();
      await registerPlayersOf(ctx.prisma, event);

      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () => ctx.settled.handle(event)),
      );

      expect(outcomes.filter((o) => o.outcome === 'processed')).toHaveLength(1);
      expect(outcomes.filter((o) => o.outcome === 'duplicate')).toHaveLength(7);
      expect(await countRows(ctx.prisma, 'score_ledger')).toBe(1);
      expect(await playerScore(ctx.prisma, event.playerId)).toBe('25.500000');
    });

    it('settles a bet once when different settlement events arrive in parallel', async () => {
      const first = settledEvent();
      await registerPlayersOf(ctx.prisma, first);
      const events = [
        first,
        ...Array.from({ length: 7 }, (_, index) =>
          settledEvent({
            betId: first.betId,
            playerId: first.playerId,
            winAmount: `${index + 30}.00`,
          }),
        ),
      ];

      const results = await Promise.allSettled(events.map((event) => ctx.settled.handle(event)));

      const processed = results.filter((r) => r.status === 'fulfilled');
      const conflicts = results.filter((r) => r.status === 'rejected');
      expect(processed).toEqual([{ status: 'fulfilled', value: { outcome: 'processed' } }]);
      expect(conflicts).toHaveLength(7);
      const ledger = await ledgerEntries(ctx.prisma, { betId: first.betId });
      expect(ledger).toHaveLength(1);
      // Каждый проигравший видит версию 1 уже применённой — тем событием, что попало в журнал.
      for (const conflict of conflicts) {
        expect(conflict).toMatchObject({
          reason: {
            code: ErrorCode.BET_VERSION_CONFLICT,
            category: 'conflict',
            details: { appliedVersion: 1, betVersion: 1, appliedEventId: ledger[0]?.eventId },
          },
        });
      }

      const bet = await findBet(ctx.prisma, first.betId);
      // Начислено ровно столько, сколько записано в применённой ставке.
      expect(ledger[0]?.amount).toBe(bet?.scoreAwarded);
      expect(await playerScore(ctx.prisma, first.playerId)).toBe(bet?.scoreAwarded);
      expect(await countRows(ctx.prisma, 'processed_events')).toBe(1);
    });

    it('debits a bet once when two different rollback events arrive at the same time', async () => {
      const settled = settledEvent();
      await registerPlayersOf(ctx.prisma, settled);
      await ctx.settled.handle(settled);
      const rollback = rollbackEvent(settled);
      const anotherRollback = rollbackEvent(settled, { betVersion: 3 });

      await withIntegrationContext(
        { overrides: [{ provide: BetsRepository, useClass: PausingBetsRepository }] },
        async (paused) => {
          const hold = (paused.get(BetsRepository) as PausingBetsRepository).holdNextLock();
          const winner = paused.rollback.handle(rollback);
          try {
            await lockTaken(hold, winner);
            const loser = paused.rollback.handle(anotherRollback);
            await waitForBlockedSessions(ctx.prisma);
            hold.release();

            await expect(winner).resolves.toEqual({ outcome: 'processed' });
            await expect(loser).rejects.toMatchObject({
              code: ErrorCode.INVALID_STATE_TRANSITION,
              details: { betStatus: 'ROLLED_BACK', eventType: 'bet.rollback' },
            });
          } finally {
            hold.release();
          }
        },
      );

      expect(await ledgerEntries(ctx.prisma, { betId: settled.betId })).toEqual([
        expect.objectContaining({ type: 'CREDIT', amount: '25.500000' }),
        expect.objectContaining({ eventId: rollback.eventId, type: 'DEBIT', amount: '25.500000' }),
      ]);
      expect(await playerScore(ctx.prisma, settled.playerId)).toBe('0.000000');
    });
  });

  describe('one player', () => {
    it('adds up 20 parallel settlements of one player exactly', async () => {
      const playerId = await createTestUser(ctx.prisma);
      // Выигрыши 1.000001, 2.000002 … 20.000020 USD: сумма 210.000210.
      const events = Array.from({ length: 20 }, (_, index) => {
        const n = index + 1;
        return settledEvent({ playerId, winAmount: `${n}.${String(n).padStart(6, '0')}` });
      });

      const outcomes = await Promise.all(events.map((event) => ctx.settled.handle(event)));

      expect(outcomes).toEqual(events.map(() => ({ outcome: 'processed' })));
      expect(await playerScore(ctx.prisma, playerId)).toBe('210.000210');
      expect(await ledgerEntries(ctx.prisma, { playerId })).toHaveLength(20);
    });

    it('keeps the score exact when settlements and rollbacks of one player interleave', async () => {
      const playerId = await createTestUser(ctx.prisma);
      const settled = Array.from({ length: 10 }, () =>
        settledEvent({ playerId, winAmount: '10.000001' }),
      );
      await Promise.all(settled.slice(0, 5).map((event) => ctx.settled.handle(event)));

      // Пять откатов уже рассчитанных ставок параллельно с пятью новыми settlement.
      await Promise.all([
        ...settled.slice(0, 5).map((event) => ctx.rollback.handle(rollbackEvent(event))),
        ...settled.slice(5).map((event) => ctx.settled.handle(event)),
      ]);

      expect(await playerScore(ctx.prisma, playerId)).toBe('50.000005');
      expect(await ledgerEntries(ctx.prisma, { playerId })).toHaveLength(15);
    });
  });

  describe('transaction retry', () => {
    it('retries the whole transaction after a deadlock', async () => {
      const a = settledEvent();
      const b = settledEvent();
      await registerPlayersOf(ctx.prisma, a, b);
      await ctx.settled.handle(a);
      await ctx.settled.handle(b);

      const meet = barrier(2);
      let executions = 0;
      // Две транзакции блокируют строки счёта в разном порядке — настоящий deadlock в PostgreSQL.
      const lockInOrder = (first: string, second: string) =>
        ctx.transactions.run('test.deadlock', async (tx) => {
          executions += 1;
          await tx.$executeRaw`UPDATE player_scores SET updated_at = NOW() WHERE player_id = ${first}::uuid`;
          await meet();
          await tx.$executeRaw`UPDATE player_scores SET updated_at = NOW() WHERE player_id = ${second}::uuid`;
        });

      await Promise.all([lockInOrder(a.playerId, b.playerId), lockInOrder(b.playerId, a.playerId)]);

      // Одна из транзакций выбрана жертвой deadlock и выполнена повторно целиком.
      expect(executions).toBe(3);
      const metrics = await ctx.metrics();
      expect(
        metricValue(metrics, 'database_transaction_failures_total', {
          operation: 'test.deadlock',
          error_code: ErrorCode.DATABASE_TRANSACTION_FAILED,
        }),
      ).toBe(1);
      expect(
        ctx.logs
          .withMessage('Transaction conflict, retrying the whole transaction')
          .filter((record) => record.operation === 'test.deadlock'),
      ).toEqual([expect.objectContaining({ level: 'warn', transactionAttempt: 1 })]);
    });

    it('gives up after DATABASE_TRANSACTION_MAX_RETRIES repeated serialization failures', async () => {
      let executions = 0;

      const error = await failureOf(
        ctx.transactions.run('test.serialization', async (tx) => {
          executions += 1;
          // Ошибка с SQLSTATE 40001 из самого PostgreSQL.
          await tx.$executeRawUnsafe(
            `DO $$ BEGIN RAISE EXCEPTION 'test serialization failure' USING ERRCODE = '40001'; END $$`,
          );
        }),
      );

      expect(sqlStateOf(error)).toBe('40001');
      // Первая попытка и DATABASE_TRANSACTION_MAX_RETRIES=3 повтора.
      expect(executions).toBe(4);
      expect(
        metricValue(await ctx.metrics(), 'database_transaction_failures_total', {
          operation: 'test.serialization',
          error_code: ErrorCode.DATABASE_TRANSACTION_FAILED,
        }),
      ).toBe(4);
      expect(
        ctx.logs
          .withMessage('Transaction conflict, retrying the whole transaction')
          .filter((record) => record.operation === 'test.serialization')
          .map((record) => record.transactionAttempt),
      ).toEqual([1, 2, 3]);
    });

    it('does not retry a transaction that failed for a non-conflict reason', async () => {
      let executions = 0;

      const error = await failureOf(
        ctx.transactions.run('test.constraint', async (tx) => {
          executions += 1;
          await tx.$executeRawUnsafe('SELECT 1 / 0');
        }),
      );

      expect(sqlStateOf(error)).toBe('22012');
      expect(executions).toBe(1);
      expect(
        metricValue(await ctx.metrics(), 'database_transaction_failures_total', {
          operation: 'test.constraint',
          error_code: ErrorCode.DATABASE_CONSTRAINT_VIOLATION,
        }),
      ).toBe(1);
    });
  });
});
