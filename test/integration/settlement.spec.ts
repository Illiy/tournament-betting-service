import { ErrorCode } from '../../src/common/exceptions/error-codes';
import {
  countRows,
  findBet,
  isEventProcessed,
  ledgerEntries,
  playerScore,
  resetDatabase,
  scoreLedgerMismatches,
} from '../support/database';
import { rollbackEvent, settledEvent, uuid } from '../support/events';
import { createIntegrationContext, type IntegrationContext } from '../support/integration';

/**
 * §12.2: settlement, ledger, player_scores, rollback, повторная доставка
 * и уникальность ключей — на реальном PostgreSQL.
 */
describe('Settlement and rollback on PostgreSQL', () => {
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
    // Проекция player_scores всегда равна сумме журнала.
    await expect(scoreLedgerMismatches(ctx.prisma)).resolves.toEqual([]);
  });

  describe('settlement', () => {
    it('stores the bet as SETTLED with the applied rate and awarded score', async () => {
      const event = settledEvent({ currency: 'EUR', stake: '50.00', winAmount: '100.00' });

      await expect(ctx.settled.handle(event)).resolves.toEqual({ outcome: 'processed' });

      await expect(findBet(ctx.prisma, event.betId)).resolves.toEqual({
        betId: event.betId,
        playerId: event.playerId,
        currency: 'EUR',
        stake: '50.00000000',
        winAmount: '100.00000000',
        exchangeRateUsd: '1.0800000000',
        scoreAwarded: '108.000000',
        status: 'SETTLED',
        eventVersion: 1,
        settledAt: event.settledAt,
      });
    });

    it('appends a CREDIT entry to the ledger', async () => {
      const event = settledEvent({ currency: 'THB', winAmount: '1000' });

      await ctx.settled.handle(event);

      await expect(ledgerEntries(ctx.prisma, { betId: event.betId })).resolves.toEqual([
        {
          playerId: event.playerId,
          betId: event.betId,
          eventId: event.eventId,
          type: 'CREDIT',
          amount: '31.000000',
        },
      ]);
    });

    it('creates and then increments the player score', async () => {
      const playerId = uuid();

      await ctx.settled.handle(settledEvent({ playerId, winAmount: '25.50' }));
      await expect(playerScore(ctx.prisma, playerId)).resolves.toBe('25.500000');

      await ctx.settled.handle(settledEvent({ playerId, winAmount: '4.50' }));
      await expect(playerScore(ctx.prisma, playerId)).resolves.toBe('30.000000');
    });

    it('registers the event in processed_events in the same transaction', async () => {
      const event = settledEvent();

      await ctx.settled.handle(event);

      await expect(isEventProcessed(ctx.prisma, event.eventId)).resolves.toBe(true);
    });

    it('awards zero points for a zero win', async () => {
      const event = settledEvent({ winAmount: '0' });

      await ctx.settled.handle(event);

      expect((await findBet(ctx.prisma, event.betId))?.scoreAwarded).toBe('0.000000');
      await expect(playerScore(ctx.prisma, event.playerId)).resolves.toBe('0.000000');
    });

    it('rejects a settlement that would take the player total past NUMERIC(20,6) and applies nothing', async () => {
      const playerId = uuid();
      // 1052631578.94736842 BTC × 95000 = 99 999 999 999 999.9999 — наибольшие очки одной ставки.
      await ctx.settled.handle(
        settledEvent({ playerId, currency: 'BTC', winAmount: '1052631578.94736842' }),
      );
      // Итог 99 999 999 999 999.999999 — последнее значение, которое помещается в NUMERIC(20,6).
      await expect(
        ctx.settled.handle(settledEvent({ playerId, winAmount: '0.000099' })),
      ).resolves.toEqual({ outcome: 'processed' });
      await expect(playerScore(ctx.prisma, playerId)).resolves.toBe('99999999999999.999999');

      const overflow = settledEvent({ playerId, winAmount: '0.000001' });
      await expect(ctx.settled.handle(overflow)).rejects.toMatchObject({
        code: ErrorCode.SCORE_OUT_OF_RANGE,
        category: 'permanent',
        details: { playerId, amount: '0.000001' },
      });

      // Транзакция откатилась целиком: ни ставки, ни записи журнала, ни регистрации в inbox.
      await expect(playerScore(ctx.prisma, playerId)).resolves.toBe('99999999999999.999999');
      await expect(findBet(ctx.prisma, overflow.betId)).resolves.toBeNull();
      await expect(ledgerEntries(ctx.prisma, { betId: overflow.betId })).resolves.toEqual([]);
      await expect(isEventProcessed(ctx.prisma, overflow.eventId)).resolves.toBe(false);
    });
  });

  describe('rollback', () => {
    it('debits exactly the awarded score and keeps the CREDIT entry', async () => {
      const settled = settledEvent({ winAmount: '25.50' });
      await ctx.settled.handle(settled);
      const rollback = rollbackEvent(settled);

      await expect(ctx.rollback.handle(rollback)).resolves.toEqual({ outcome: 'processed' });

      await expect(ledgerEntries(ctx.prisma, { betId: settled.betId })).resolves.toEqual([
        expect.objectContaining({ type: 'CREDIT', amount: '25.500000', eventId: settled.eventId }),
        expect.objectContaining({ type: 'DEBIT', amount: '25.500000', eventId: rollback.eventId }),
      ]);
      await expect(playerScore(ctx.prisma, settled.playerId)).resolves.toBe('0.000000');
      expect(await findBet(ctx.prisma, settled.betId)).toMatchObject({
        status: 'ROLLED_BACK',
        eventVersion: 2,
        scoreAwarded: '25.500000',
      });
    });

    it('leaves the other bets of the player untouched', async () => {
      const playerId = uuid();
      const first = settledEvent({ playerId, winAmount: '10' });
      const second = settledEvent({ playerId, winAmount: '7.25' });
      await ctx.settled.handle(first);
      await ctx.settled.handle(second);

      await ctx.rollback.handle(rollbackEvent(first));

      await expect(playerScore(ctx.prisma, playerId)).resolves.toBe('7.250000');
      expect((await findBet(ctx.prisma, second.betId))?.status).toBe('SETTLED');
    });

    it('rejects a rollback of an unknown bet as retryable without registering the event', async () => {
      const rollback = rollbackEvent({ betId: uuid(), playerId: uuid() });

      await expect(ctx.rollback.handle(rollback)).rejects.toMatchObject({
        code: ErrorCode.BET_NOT_FOUND,
        category: 'retryable',
      });

      // Событие не помечено обработанным: повторная доставка сможет его применить.
      await expect(isEventProcessed(ctx.prisma, rollback.eventId)).resolves.toBe(false);
      await expect(countRows(ctx.prisma, 'score_ledger')).resolves.toBe(0);
    });

    it('applies a rollback that arrived before the settlement once the bet is settled', async () => {
      const settled = settledEvent({ winAmount: '12' });
      const rollback = rollbackEvent(settled);

      await expect(ctx.rollback.handle(rollback)).rejects.toMatchObject({
        code: ErrorCode.BET_NOT_FOUND,
      });
      await ctx.settled.handle(settled);
      // Повторная доставка того же rollback (retry-очередь в приложении).
      await expect(ctx.rollback.handle(rollback)).resolves.toEqual({ outcome: 'processed' });

      await expect(playerScore(ctx.prisma, settled.playerId)).resolves.toBe('0.000000');
    });

    it('rejects a rollback whose playerId does not match the bet', async () => {
      const settled = settledEvent();
      await ctx.settled.handle(settled);

      await expect(
        ctx.rollback.handle(rollbackEvent({ betId: settled.betId, playerId: uuid() })),
      ).rejects.toMatchObject({ code: ErrorCode.PLAYER_MISMATCH, category: 'conflict' });

      expect((await findBet(ctx.prisma, settled.betId))?.status).toBe('SETTLED');
      await expect(playerScore(ctx.prisma, settled.playerId)).resolves.toBe('25.500000');
    });
  });

  describe('redelivery', () => {
    it('ignores a redelivered settlement with the same eventId', async () => {
      const event = settledEvent();
      await ctx.settled.handle(event);

      await expect(ctx.settled.handle(event)).resolves.toEqual({ outcome: 'duplicate' });

      await expect(playerScore(ctx.prisma, event.playerId)).resolves.toBe('25.500000');
      await expect(countRows(ctx.prisma, 'score_ledger')).resolves.toBe(1);
    });

    it('treats a second settlement of the same bet with a new eventId as a business conflict', async () => {
      const event = settledEvent();
      await ctx.settled.handle(event);
      const another = settledEvent({
        betId: event.betId,
        playerId: event.playerId,
        winAmount: '999',
        eventVersion: 2,
      });

      await expect(ctx.settled.handle(another)).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE_TRANSITION,
        category: 'conflict',
      });

      await expect(playerScore(ctx.prisma, event.playerId)).resolves.toBe('25.500000');
      await expect(isEventProcessed(ctx.prisma, another.eventId)).resolves.toBe(false);
      expect((await findBet(ctx.prisma, event.betId))?.winAmount).toBe('25.50000000');
    });

    it('treats a resent settlement with the same version as a stale event', async () => {
      const event = settledEvent();
      await ctx.settled.handle(event);

      await expect(
        ctx.settled.handle(settledEvent({ betId: event.betId, playerId: event.playerId })),
      ).rejects.toMatchObject({ code: ErrorCode.STALE_EVENT_VERSION });
      await expect(countRows(ctx.prisma, 'score_ledger')).resolves.toBe(1);
    });

    it('ignores a redelivered rollback with the same eventId', async () => {
      const settled = settledEvent();
      await ctx.settled.handle(settled);
      const rollback = rollbackEvent(settled);
      await ctx.rollback.handle(rollback);

      await expect(ctx.rollback.handle(rollback)).resolves.toEqual({ outcome: 'duplicate' });

      await expect(countRows(ctx.prisma, 'score_ledger')).resolves.toBe(2);
      await expect(playerScore(ctx.prisma, settled.playerId)).resolves.toBe('0.000000');
    });

    it('does not debit twice for a second rollback with a new eventId', async () => {
      const settled = settledEvent();
      await ctx.settled.handle(settled);
      await ctx.rollback.handle(rollbackEvent(settled));
      const second = rollbackEvent(settled, { eventVersion: 3 });

      await expect(ctx.rollback.handle(second)).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE_TRANSITION,
        category: 'conflict',
      });
      await expect(
        ctx.rollback.handle(rollbackEvent(settled, { eventVersion: 2 })),
      ).rejects.toMatchObject({ code: ErrorCode.STALE_EVENT_VERSION });

      await expect(countRows(ctx.prisma, 'score_ledger')).resolves.toBe(2);
      await expect(isEventProcessed(ctx.prisma, second.eventId)).resolves.toBe(false);
    });
  });

  describe('database constraints', () => {
    it('rejects a duplicate eventId in processed_events', async () => {
      const eventId = uuid();
      const insert = () =>
        ctx.prisma.$executeRaw`
          INSERT INTO processed_events (event_id, event_type) VALUES (${eventId}::uuid, 'bet.settled')
        `;
      await insert();

      await expect(insert()).rejects.toThrow(/processed_events_pkey|Unique constraint/i);
    });

    it('rejects a duplicate betId in bets', async () => {
      const event = settledEvent();
      await ctx.settled.handle(event);

      await expect(
        ctx.prisma.$executeRaw`
          INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, status, event_version)
          VALUES (${event.betId}::uuid, ${uuid()}::uuid, 'USD', 1, 1, 'PENDING', 1)
        `,
      ).rejects.toThrow(/bets_pkey|Unique constraint/i);
    });

    it('allows only one CREDIT per bet and one ledger entry per event', async () => {
      const event = settledEvent();
      await ctx.settled.handle(event);
      const extraEvent = uuid();
      await ctx.prisma.$executeRaw`
        INSERT INTO processed_events (event_id, event_type) VALUES (${extraEvent}::uuid, 'bet.settled')
      `;

      await expect(
        ctx.prisma.$executeRaw`
          INSERT INTO score_ledger (player_id, bet_id, event_id, type, amount)
          VALUES (${event.playerId}::uuid, ${event.betId}::uuid, ${extraEvent}::uuid, 'CREDIT', 1)
        `,
      ).rejects.toThrow(/uq_score_ledger_bet_type|Unique constraint/i);
      await expect(
        ctx.prisma.$executeRaw`
          INSERT INTO score_ledger (player_id, bet_id, event_id, type, amount)
          VALUES (${event.playerId}::uuid, ${event.betId}::uuid, ${event.eventId}::uuid, 'DEBIT', 1)
        `,
      ).rejects.toThrow(/score_ledger_event_id_key|Unique constraint/i);
    });

    it('does not allow a negative player score', async () => {
      const event = settledEvent();
      await ctx.settled.handle(event);

      await expect(
        ctx.prisma.$executeRaw`
          UPDATE player_scores SET total_score = -1 WHERE player_id = ${event.playerId}::uuid
        `,
      ).rejects.toThrow(/chk_player_scores_total_non_negative|check constraint/i);
    });
  });
});
