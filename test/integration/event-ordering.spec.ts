import { ErrorCode } from '../../apps/api/src/common/exceptions/error-codes';
import { BetVersionGapError } from '../../apps/api/src/common/exceptions/event-processing.exceptions';
import {
  countRows,
  findBet,
  isEventProcessed,
  ledgerEntries,
  playerScore,
  resetDatabase,
  scoreLedgerMismatches,
} from '../support/database';
import { registerPlayersOf, rollbackEvent, settledEvent } from '../support/events';
import {
  createIntegrationContext,
  failureOf,
  type IntegrationContext,
} from '../support/integration';
import { createTestUser } from '../support/players';

/**
 * §27.5: строгая последовательность версий ставки под блокировкой строки. Применяется только
 * betVersion = current + 1; пропуск версии — BET_VERSION_GAP (retryable: ограниченный retry,
 * затем DLQ), уже применённая версия — BET_VERSION_CONFLICT, старая — STALE_BET_VERSION.
 * Отказ откатывает всю транзакцию вместе со строкой inbox: повтор сможет применить событие.
 */
describe('Bet version sequencing on PostgreSQL', () => {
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

  describe('a missing previous version', () => {
    it('does not settle a new bet from version 2 and keeps nothing of the transaction', async () => {
      const event = settledEvent({ betVersion: 2 });
      await registerPlayersOf(ctx.prisma, event);

      const error = await failureOf(ctx.settled.handle(event));

      expect(error).toBeInstanceOf(BetVersionGapError);
      expect(error).toMatchObject({
        code: ErrorCode.BET_VERSION_GAP,
        category: 'retryable',
        details: { betId: event.betId, appliedVersion: 0, expectedVersion: 1, betVersion: 2 },
      });
      // Строка PENDING, созданная до проверки версии, откатилась вместе со строкой inbox.
      await expect(findBet(ctx.prisma, event.betId)).resolves.toBeNull();
      await expect(isEventProcessed(ctx.prisma, event.eventId)).resolves.toBe(false);
      await expect(countRows(ctx.prisma, 'processed_events')).resolves.toBe(0);
      await expect(countRows(ctx.prisma, 'score_ledger')).resolves.toBe(0);
      await expect(playerScore(ctx.prisma, event.playerId)).resolves.toBe('0.000000');
    });

    it('does not apply a rollback that skips a version of a settled bet', async () => {
      const settled = settledEvent();
      await registerPlayersOf(ctx.prisma, settled);
      await ctx.settled.handle(settled);
      const early = rollbackEvent(settled, { betVersion: 3 });

      await expect(ctx.rollback.handle(early)).rejects.toMatchObject({
        code: ErrorCode.BET_VERSION_GAP,
        category: 'retryable',
        details: { appliedVersion: 1, expectedVersion: 2, betVersion: 3 },
      });

      expect(await findBet(ctx.prisma, settled.betId)).toMatchObject({
        status: 'SETTLED',
        betVersion: 1,
      });
      await expect(isEventProcessed(ctx.prisma, early.eventId)).resolves.toBe(false);
      await expect(ledgerEntries(ctx.prisma, { betId: settled.betId })).resolves.toHaveLength(1);
      await expect(playerScore(ctx.prisma, settled.playerId)).resolves.toBe('25.500000');
    });

    it('checks the version before the state: the retried event meets the state it waited for', async () => {
      const settled = settledEvent();
      await registerPlayersOf(ctx.prisma, settled);
      await ctx.settled.handle(settled);
      const third = rollbackEvent(settled, { betVersion: 3 });

      await expect(ctx.rollback.handle(third)).rejects.toMatchObject({
        code: ErrorCode.BET_VERSION_GAP,
      });
      await ctx.rollback.handle(rollbackEvent(settled));
      // Версия 2 применена: версия 3 теперь следующая, но переход ROLLED_BACK → rollback запрещён.
      await expect(ctx.rollback.handle(third)).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE_TRANSITION,
        category: 'conflict',
      });
      await expect(playerScore(ctx.prisma, settled.playerId)).resolves.toBe('0.000000');
    });
  });

  describe('a version that was already applied', () => {
    it('rejects a settlement older than the applied rollback as stale', async () => {
      const settled = settledEvent();
      await registerPlayersOf(ctx.prisma, settled);
      await ctx.settled.handle(settled);
      await ctx.rollback.handle(rollbackEvent(settled));
      const stale = settledEvent({
        betId: settled.betId,
        playerId: settled.playerId,
        winAmount: '50.00',
      });

      await expect(ctx.settled.handle(stale)).rejects.toMatchObject({
        code: ErrorCode.STALE_BET_VERSION,
        category: 'conflict',
        details: {
          betId: settled.betId,
          betStatus: 'ROLLED_BACK',
          appliedVersion: 2,
          betVersion: 1,
        },
      });

      expect(await findBet(ctx.prisma, settled.betId)).toMatchObject({
        status: 'ROLLED_BACK',
        betVersion: 2,
        winAmount: '25.50000000',
      });
      await expect(isEventProcessed(ctx.prisma, stale.eventId)).resolves.toBe(false);
      await expect(playerScore(ctx.prisma, settled.playerId)).resolves.toBe('0.000000');
    });

    it('rejects a rollback of version 1 as a conflict with the applied settlement', async () => {
      const settled = settledEvent();
      await registerPlayersOf(ctx.prisma, settled);
      await ctx.settled.handle(settled);

      await expect(
        ctx.rollback.handle(rollbackEvent(settled, { betVersion: 1 })),
      ).rejects.toMatchObject({
        code: ErrorCode.BET_VERSION_CONFLICT,
        details: { appliedVersion: 1, betVersion: 1, appliedEventId: settled.eventId },
      });
      expect((await findBet(ctx.prisma, settled.betId))?.status).toBe('SETTLED');
    });
  });

  describe('order of the checks', () => {
    it('reports a foreign player before a version gap', async () => {
      const settled = settledEvent();
      await registerPlayersOf(ctx.prisma, settled);
      await ctx.settled.handle(settled);
      const stranger = await createTestUser(ctx.prisma);

      await expect(
        ctx.rollback.handle(
          rollbackEvent({ betId: settled.betId, playerId: stranger }, { betVersion: 5 }),
        ),
      ).rejects.toMatchObject({ code: ErrorCode.PLAYER_MISMATCH });
    });

    it('reports a reused eventId before anything else', async () => {
      const settled = settledEvent();
      await registerPlayersOf(ctx.prisma, settled);
      await ctx.settled.handle(settled);

      // Inbox — первый шаг транзакции: неизвестный игрок и пропуск версии уже не важны.
      await expect(
        ctx.rollback.handle({
          ...rollbackEvent(settled, { betVersion: 7 }),
          eventId: settled.eventId,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.EVENT_ID_CONFLICT });
    });
  });
});
