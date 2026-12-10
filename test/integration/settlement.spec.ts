import { ErrorCode } from '../../apps/api/src/common/exceptions/error-codes';
import {
  EventIdConflictError,
  PlayerNotFoundError,
} from '../../apps/api/src/common/exceptions/event-processing.exceptions';
import { eventFingerprint } from '../../apps/api/src/modules/events/event-fingerprint';
import {
  countRows,
  findBet,
  inboxEntry,
  isEventProcessed,
  ledgerEntries,
  playerScore,
  resetDatabase,
  scoreLedgerMismatches,
} from '../support/database';
import { registerPlayersOf, rollbackEvent, settledEvent, uuid } from '../support/events';
import {
  createIntegrationContext,
  failureOf,
  type IntegrationContext,
} from '../support/integration';
import { createTestUser } from '../support/players';
import { defaultRateConfigVersion } from '../support/rate-snapshots';

/**
 * §12.2: settlement, ledger, player_scores, rollback, повторная доставка, проверка игрока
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

  /** Событие зарегистрированного игрока: Worker не создаёт пользователей сам. */
  async function ofPlayer<T extends { playerId: string }>(event: T): Promise<T> {
    await registerPlayersOf(ctx.prisma, event);
    return event;
  }

  describe('settlement', () => {
    it('stores the bet as SETTLED with the applied rate, its version and the awarded score', async () => {
      const event = await ofPlayer(
        settledEvent({ currency: 'EUR', stake: '50.00', winAmount: '100.00' }),
      );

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
        betVersion: 1,
        rateConfigVersion: defaultRateConfigVersion(),
        settledAt: event.settledAt,
      });
    });

    // §5.1: winAmount — чистый выигрыш. Ставка не вычитается и не прибавляется.
    it('scores the net win only: the stake is neither subtracted nor added', async () => {
      const event = await ofPlayer(
        settledEvent({ currency: 'EUR', stake: '50.00', winAmount: '70.50' }),
      );

      await ctx.settled.handle(event);

      // 70.50 × 1.08 = 76.14; при gross payout 120.50 было бы 130.14, при 70.50 − 50 — 22.14.
      expect((await findBet(ctx.prisma, event.betId))?.scoreAwarded).toBe('76.140000');
      await expect(playerScore(ctx.prisma, event.playerId)).resolves.toBe('76.140000');
    });

    it('appends a CREDIT entry to the ledger', async () => {
      const event = await ofPlayer(settledEvent({ currency: 'THB', winAmount: '1000' }));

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

    it('increments the zero score the player got at registration', async () => {
      const playerId = await createTestUser(ctx.prisma);
      await expect(playerScore(ctx.prisma, playerId)).resolves.toBe('0.000000');

      await ctx.settled.handle(settledEvent({ playerId, winAmount: '25.50' }));
      await expect(playerScore(ctx.prisma, playerId)).resolves.toBe('25.500000');

      await ctx.settled.handle(settledEvent({ playerId, winAmount: '4.50' }));
      await expect(playerScore(ctx.prisma, playerId)).resolves.toBe('30.000000');
    });

    it('registers the event in the inbox with its fingerprint, schema and bet version', async () => {
      const event = await ofPlayer(settledEvent());

      await ctx.settled.handle(event);

      await expect(inboxEntry(ctx.prisma, event.eventId)).resolves.toEqual({
        eventId: event.eventId,
        eventType: 'bet.settled',
        payloadHash: eventFingerprint(event),
        schemaVersion: 1,
        betId: event.betId,
        betVersion: 1,
      });
    });

    // §27.1: событие исходного формата задания — без версии схемы.
    it('stores no schema version for an event of the original format', async () => {
      const event = await ofPlayer(settledEvent({ schemaVersion: null }));

      await ctx.settled.handle(event);

      expect((await inboxEntry(ctx.prisma, event.eventId))?.schemaVersion).toBeNull();
    });

    it('awards zero points for a zero win', async () => {
      const event = await ofPlayer(settledEvent({ winAmount: '0' }));

      await ctx.settled.handle(event);

      expect((await findBet(ctx.prisma, event.betId))?.scoreAwarded).toBe('0.000000');
      await expect(playerScore(ctx.prisma, event.playerId)).resolves.toBe('0.000000');
      await expect(ledgerEntries(ctx.prisma, { betId: event.betId })).resolves.toEqual([
        expect.objectContaining({ type: 'CREDIT', amount: '0.000000' }),
      ]);
    });

    it('rejects a settlement that would take the player total past NUMERIC(20,6) and applies nothing', async () => {
      const playerId = await createTestUser(ctx.prisma);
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

  // §26.2, §27.3: playerId — зарегистрированный PLAYER; пользователь не создаётся.
  describe('player check', () => {
    it('rejects a settlement of an unknown player as permanent and creates nothing', async () => {
      const event = settledEvent();

      const error = await failureOf(ctx.settled.handle(event));

      expect(error).toBeInstanceOf(PlayerNotFoundError);
      expect(error).toMatchObject({
        code: ErrorCode.PLAYER_NOT_FOUND,
        category: 'permanent',
        details: { playerId: event.playerId },
      });
      await expect(countRows(ctx.prisma, 'users')).resolves.toBe(0);
      await expect(countRows(ctx.prisma, 'player_scores')).resolves.toBe(0);
      await expect(findBet(ctx.prisma, event.betId)).resolves.toBeNull();
      await expect(isEventProcessed(ctx.prisma, event.eventId)).resolves.toBe(false);
    });

    it('rejects a settlement for an administrator: only players take part in the rating', async () => {
      const adminId = await createTestUser(ctx.prisma, { role: 'ADMIN' });
      const event = settledEvent({ playerId: adminId });

      await expect(ctx.settled.handle(event)).rejects.toMatchObject({
        code: ErrorCode.PLAYER_NOT_FOUND,
      });
      await expect(playerScore(ctx.prisma, adminId)).resolves.toBeNull();
      await expect(isEventProcessed(ctx.prisma, event.eventId)).resolves.toBe(false);
    });

    it('rejects a rollback of an unknown player before it looks for the bet', async () => {
      const rollback = rollbackEvent({ betId: uuid(), playerId: uuid() });

      // Иначе это был бы BET_NOT_FOUND и бесполезные повторы до DLQ.
      await expect(ctx.rollback.handle(rollback)).rejects.toMatchObject({
        code: ErrorCode.PLAYER_NOT_FOUND,
        category: 'permanent',
      });
      await expect(isEventProcessed(ctx.prisma, rollback.eventId)).resolves.toBe(false);
    });

    // Политика исключения заблокированных игроков не утверждена (§30.1): события применяются.
    it('applies the events of a blocked player', async () => {
      const playerId = await createTestUser(ctx.prisma, { status: 'BLOCKED' });

      await expect(
        ctx.settled.handle(settledEvent({ playerId, winAmount: '5.00' })),
      ).resolves.toEqual({ outcome: 'processed' });
      await expect(playerScore(ctx.prisma, playerId)).resolves.toBe('5.000000');
    });
  });

  describe('rollback', () => {
    it('debits exactly the awarded score and keeps the CREDIT entry', async () => {
      const settled = await ofPlayer(settledEvent({ winAmount: '25.50' }));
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
        betVersion: 2,
        scoreAwarded: '25.500000',
        rateConfigVersion: defaultRateConfigVersion(),
      });
      await expect(inboxEntry(ctx.prisma, rollback.eventId)).resolves.toMatchObject({
        eventType: 'bet.rollback',
        betId: settled.betId,
        betVersion: 2,
      });
    });

    it('leaves the other bets of the player untouched', async () => {
      const playerId = await createTestUser(ctx.prisma);
      const first = settledEvent({ playerId, winAmount: '10' });
      const second = settledEvent({ playerId, winAmount: '7.25' });
      await ctx.settled.handle(first);
      await ctx.settled.handle(second);

      await ctx.rollback.handle(rollbackEvent(first));

      await expect(playerScore(ctx.prisma, playerId)).resolves.toBe('7.250000');
      expect((await findBet(ctx.prisma, second.betId))?.status).toBe('SETTLED');
    });

    it('rejects a rollback of an unknown bet as retryable without registering the event', async () => {
      const playerId = await createTestUser(ctx.prisma);
      const rollback = rollbackEvent({ betId: uuid(), playerId });

      await expect(ctx.rollback.handle(rollback)).rejects.toMatchObject({
        code: ErrorCode.BET_NOT_FOUND,
        category: 'retryable',
      });

      // Событие не помечено обработанным: повторная доставка сможет его применить.
      await expect(isEventProcessed(ctx.prisma, rollback.eventId)).resolves.toBe(false);
      await expect(countRows(ctx.prisma, 'score_ledger')).resolves.toBe(0);
    });

    it('applies a rollback that arrived before the settlement once the bet is settled', async () => {
      const settled = await ofPlayer(settledEvent({ winAmount: '12' }));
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
      const settled = await ofPlayer(settledEvent());
      await ctx.settled.handle(settled);
      const stranger = await createTestUser(ctx.prisma);

      await expect(
        ctx.rollback.handle(rollbackEvent({ betId: settled.betId, playerId: stranger })),
      ).rejects.toMatchObject({
        code: ErrorCode.PLAYER_MISMATCH,
        category: 'conflict',
        details: { betId: settled.betId, betPlayerId: settled.playerId, eventPlayerId: stranger },
      });

      expect((await findBet(ctx.prisma, settled.betId))?.status).toBe('SETTLED');
      await expect(playerScore(ctx.prisma, settled.playerId)).resolves.toBe('25.500000');
      await expect(playerScore(ctx.prisma, stranger)).resolves.toBe('0.000000');
    });
  });

  describe('redelivery', () => {
    it('ignores a redelivered settlement with the same eventId', async () => {
      const event = await ofPlayer(settledEvent());
      await ctx.settled.handle(event);

      await expect(ctx.settled.handle(event)).resolves.toEqual({ outcome: 'duplicate' });

      await expect(playerScore(ctx.prisma, event.playerId)).resolves.toBe('25.500000');
      await expect(countRows(ctx.prisma, 'score_ledger')).resolves.toBe(1);
    });

    it('treats the same settlement in the original format as a duplicate', async () => {
      const event = await ofPlayer(settledEvent());
      await ctx.settled.handle(event);

      // Тот же eventId (AMQP messageId) и то же содержимое без полей расширения.
      await expect(ctx.settled.handle({ ...event, schemaVersion: null })).resolves.toEqual({
        outcome: 'duplicate',
      });
      expect((await inboxEntry(ctx.prisma, event.eventId))?.schemaVersion).toBe(1);
    });

    it('treats a settlement of the next version of a settled bet as an invalid transition', async () => {
      const event = await ofPlayer(settledEvent());
      await ctx.settled.handle(event);
      const another = settledEvent({
        betId: event.betId,
        playerId: event.playerId,
        winAmount: '999',
        betVersion: 2,
      });

      await expect(ctx.settled.handle(another)).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE_TRANSITION,
        category: 'conflict',
        details: { betId: event.betId, betStatus: 'SETTLED', eventType: 'bet.settled' },
      });

      await expect(playerScore(ctx.prisma, event.playerId)).resolves.toBe('25.500000');
      await expect(isEventProcessed(ctx.prisma, another.eventId)).resolves.toBe(false);
      expect((await findBet(ctx.prisma, event.betId))?.winAmount).toBe('25.50000000');
    });

    it('treats a resent settlement of the applied version as a version conflict', async () => {
      const event = await ofPlayer(settledEvent());
      await ctx.settled.handle(event);
      const resent = settledEvent({ betId: event.betId, playerId: event.playerId });

      await expect(ctx.settled.handle(resent)).rejects.toMatchObject({
        code: ErrorCode.BET_VERSION_CONFLICT,
        category: 'conflict',
        // Событие, которое уже применило эту версию, — для разбора конфликта.
        details: {
          betId: event.betId,
          appliedVersion: 1,
          betVersion: 1,
          appliedEventId: event.eventId,
        },
      });
      await expect(countRows(ctx.prisma, 'score_ledger')).resolves.toBe(1);
      await expect(isEventProcessed(ctx.prisma, resent.eventId)).resolves.toBe(false);
    });

    it('ignores a redelivered rollback with the same eventId', async () => {
      const settled = await ofPlayer(settledEvent());
      await ctx.settled.handle(settled);
      const rollback = rollbackEvent(settled);
      await ctx.rollback.handle(rollback);

      await expect(ctx.rollback.handle(rollback)).resolves.toEqual({ outcome: 'duplicate' });

      await expect(countRows(ctx.prisma, 'score_ledger')).resolves.toBe(2);
      await expect(playerScore(ctx.prisma, settled.playerId)).resolves.toBe('0.000000');
    });

    it('does not debit twice for a second rollback with a new eventId', async () => {
      const settled = await ofPlayer(settledEvent());
      await ctx.settled.handle(settled);
      const first = rollbackEvent(settled);
      await ctx.rollback.handle(first);
      const next = rollbackEvent(settled, { betVersion: 3 });
      const sameVersion = rollbackEvent(settled, { betVersion: 2 });

      await expect(ctx.rollback.handle(next)).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE_TRANSITION,
        category: 'conflict',
        details: { betStatus: 'ROLLED_BACK', eventType: 'bet.rollback' },
      });
      await expect(ctx.rollback.handle(sameVersion)).rejects.toMatchObject({
        code: ErrorCode.BET_VERSION_CONFLICT,
        details: { appliedVersion: 2, betVersion: 2, appliedEventId: first.eventId },
      });

      await expect(countRows(ctx.prisma, 'score_ledger')).resolves.toBe(2);
      await expect(isEventProcessed(ctx.prisma, next.eventId)).resolves.toBe(false);
      await expect(isEventProcessed(ctx.prisma, sameVersion.eventId)).resolves.toBe(false);
    });

    it('rejects a reused eventId with other content without changing the first effect', async () => {
      const original = await ofPlayer(settledEvent({ winAmount: '25.50' }));
      await ctx.settled.handle(original);

      const error = await failureOf(ctx.settled.handle({ ...original, winAmount: '999.00' }));

      expect(error).toBeInstanceOf(EventIdConflictError);
      expect(error).toMatchObject({
        code: ErrorCode.EVENT_ID_CONFLICT,
        category: 'permanent',
        details: { eventId: original.eventId, registeredEventType: 'bet.settled' },
      });
      await expect(playerScore(ctx.prisma, original.playerId)).resolves.toBe('25.500000');
      expect((await findBet(ctx.prisma, original.betId))?.winAmount).toBe('25.50000000');
    });
  });

  describe('database constraints', () => {
    async function registerEvent(eventId: string, betId: string): Promise<void> {
      await ctx.prisma.$executeRaw`
        INSERT INTO processed_events (event_id, event_type, payload_hash, schema_version, bet_id, bet_version)
        VALUES (${eventId}::uuid, 'bet.settled', ${'0'.repeat(64)}, 1, ${betId}::uuid, 1)
      `;
    }

    it('rejects a duplicate eventId in processed_events', async () => {
      const eventId = uuid();
      await registerEvent(eventId, uuid());

      await expect(registerEvent(eventId, uuid())).rejects.toThrow(
        /processed_events_pkey|Unique constraint/i,
      );
    });

    const HASH = `'${'0'.repeat(64)}'`;

    it.each([
      ['an event without a fingerprint', { payloadHash: 'NULL' }, /payload_hash|null value/i],
      [
        'an unknown event type',
        { eventType: "'bet.cancelled'" },
        /chk_processed_events_event_type/,
      ],
      ['a bet version of 0', { betVersion: '0' }, /chk_processed_events_bet_version_positive/],
      [
        'a schema version of 0',
        { schemaVersion: '0' },
        /chk_processed_events_schema_version_positive/,
      ],
    ])('rejects %s in processed_events', async (_case, change, error) => {
      const row = {
        payloadHash: HASH,
        schemaVersion: '1',
        eventType: "'bet.settled'",
        betVersion: '1',
        ...change,
      };
      await expect(
        ctx.prisma.$executeRawUnsafe(
          `INSERT INTO processed_events
             (event_id, event_type, payload_hash, schema_version, bet_id, bet_version)
           VALUES ('${uuid()}'::uuid, ${row.eventType}, ${row.payloadHash}, ${row.schemaVersion},
                   '${uuid()}'::uuid, ${row.betVersion})`,
        ),
      ).rejects.toThrow(error);
    });

    it('rejects a duplicate betId in bets', async () => {
      const event = await ofPlayer(settledEvent());
      await ctx.settled.handle(event);

      await expect(
        ctx.prisma.$executeRaw`
          INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, status, bet_version)
          VALUES (${event.betId}::uuid, ${event.playerId}::uuid, 'USD', 1, 1, 'PENDING', 1)
        `,
      ).rejects.toThrow(/bets_pkey|Unique constraint/i);
    });

    it('rejects a bet, a ledger entry and a score of a user that does not exist', async () => {
      const ghost = uuid();

      await expect(
        ctx.prisma.$executeRaw`
          INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, status, bet_version)
          VALUES (${uuid()}::uuid, ${ghost}::uuid, 'USD', 1, 1, 'PENDING', 1)
        `,
      ).rejects.toThrow(/bets_player_id_fkey|Foreign key/i);
      await expect(
        ctx.prisma.$executeRaw`
          INSERT INTO player_scores (player_id, total_score, updated_at) VALUES (${ghost}::uuid, 0, NOW())
        `,
      ).rejects.toThrow(/player_scores_player_id_fkey|Foreign key/i);
    });

    // §6.5: ставка строго больше нуля, рассчитанная ставка хранит курс и его версию.
    it('rejects a zero stake and a settled bet without the rate version', async () => {
      const playerId = await createTestUser(ctx.prisma);

      await expect(
        ctx.prisma.$executeRaw`
          INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, status, bet_version)
          VALUES (${uuid()}::uuid, ${playerId}::uuid, 'USD', 0, 1, 'PENDING', 1)
        `,
      ).rejects.toThrow(/chk_bets_stake_positive/);
      await expect(
        ctx.prisma.$executeRaw`
          INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, status, bet_version,
                            exchange_rate_usd, score_awarded, settled_at)
          VALUES (${uuid()}::uuid, ${playerId}::uuid, 'USD', 1, 1, 'SETTLED', 1, 1, 1, NOW())
        `,
      ).rejects.toThrow(/chk_bets_settlement_data/);
    });

    it('allows only one CREDIT per bet and one ledger entry per event', async () => {
      const event = await ofPlayer(settledEvent());
      await ctx.settled.handle(event);
      const extraEvent = uuid();
      await registerEvent(extraEvent, event.betId);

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
      const event = await ofPlayer(settledEvent());
      await ctx.settled.handle(event);

      await expect(
        ctx.prisma.$executeRaw`
          UPDATE player_scores SET total_score = -1 WHERE player_id = ${event.playerId}::uuid
        `,
      ).rejects.toThrow(/chk_player_scores_total_non_negative|check constraint/i);
    });
  });
});
