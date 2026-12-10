import { ErrorCode } from '../../apps/api/src/common/exceptions/error-codes';
import { sqlStateOf } from '../../apps/api/src/infrastructure/database/database-errors';
import { BetsRepository } from '../../apps/api/src/modules/bets/bets.repository';
import { PlayerScoresRepository } from '../../apps/api/src/modules/bets/player-scores.repository';
import { ScoreLedgerRepository } from '../../apps/api/src/modules/bets/score-ledger.repository';
import { ProcessedEventsRepository } from '../../apps/api/src/modules/events/processed-events.repository';
import {
  countRows,
  findBet,
  isEventProcessed,
  ledgerEntries,
  playerScore,
  resetDatabase,
  scoreLedgerMismatches,
  setPlayerScore,
  waitForBlockedSessions,
} from '../support/database';
import { registerPlayersOf, rollbackEvent, settledEvent } from '../support/events';
import {
  FailAfterClaimRepository,
  FailAfterLedgerInsertRepository,
  FailingCreditRepository,
  lockTaken,
  PausingBetsRepository,
  PausingPlayerScoresRepository,
} from '../support/failpoints';
import {
  createIntegrationContext,
  failureOf,
  type IntegrationContext,
  withIntegrationContext,
} from '../support/integration';
import { createTestUser } from '../support/players';
import { defaultRateConfigVersion, removeTestRateSnapshots } from '../support/rate-snapshots';

/** SQLSTATE деления на ноль: так срабатывает failpoint `SELECT 1 / 0`. */
const FAILPOINT_SQLSTATE = '22012';
/** SQLSTATE нарушения CHECK-ограничения. */
const CHECK_VIOLATION_SQLSTATE = '23514';

/**
 * §21.11: дополнительные тесты атомарности на реальном PostgreSQL.
 * Номера тестов совпадают с пунктами списка в документации.
 */
describe('Atomicity of event processing (§21.11)', () => {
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
    // После любого сбоя проекция player_scores совпадает с журналом.
    await expect(scoreLedgerMismatches(ctx.prisma)).resolves.toEqual([]);
  });

  it('1. an error after the processed_events insert does not keep the event registration', async () => {
    const event = settledEvent();
    await registerPlayersOf(ctx.prisma, event);

    await withIntegrationContext(
      { overrides: [{ provide: ProcessedEventsRepository, useClass: FailAfterClaimRepository }] },
      async (failing) => {
        expect(sqlStateOf(await failureOf(failing.settled.handle(event)))).toBe(FAILPOINT_SQLSTATE);
      },
    );

    expect(await isEventProcessed(ctx.prisma, event.eventId)).toBe(false);
    expect(await countRows(ctx.prisma, 'bets')).toBe(0);
    expect(await countRows(ctx.prisma, 'score_ledger')).toBe(0);
    // Нулевой счёт, созданный регистрацией игрока, не изменился.
    expect(await playerScore(ctx.prisma, event.playerId)).toBe('0.000000');

    // Повторная доставка того же события не считается дубликатом и применяется один раз.
    await expect(ctx.settled.handle(event)).resolves.toEqual({ outcome: 'processed' });
    expect(await playerScore(ctx.prisma, event.playerId)).toBe('25.500000');
  });

  describe('2. an error after the score_ledger insert', () => {
    const failingLedger = {
      overrides: [{ provide: ScoreLedgerRepository, useClass: FailAfterLedgerInsertRepository }],
    };

    it('rolls back the CREDIT, the bet and the score of a settlement together', async () => {
      const event = settledEvent();
      await registerPlayersOf(ctx.prisma, event);

      await withIntegrationContext(failingLedger, async (failing) => {
        expect(sqlStateOf(await failureOf(failing.settled.handle(event)))).toBe(FAILPOINT_SQLSTATE);
      });

      expect(await findBet(ctx.prisma, event.betId)).toBeNull();
      expect(await ledgerEntries(ctx.prisma)).toEqual([]);
      expect(await playerScore(ctx.prisma, event.playerId)).toBe('0.000000');
      expect(await isEventProcessed(ctx.prisma, event.eventId)).toBe(false);
    });

    it('rolls back the DEBIT, the score and the status change of a rollback together', async () => {
      const settled = settledEvent();
      await registerPlayersOf(ctx.prisma, settled);
      await ctx.settled.handle(settled);
      const rollback = rollbackEvent(settled);

      await withIntegrationContext(failingLedger, async (failing) => {
        expect(sqlStateOf(await failureOf(failing.rollback.handle(rollback)))).toBe(
          FAILPOINT_SQLSTATE,
        );
      });

      expect(await findBet(ctx.prisma, settled.betId)).toMatchObject({
        status: 'SETTLED',
        betVersion: 1,
      });
      expect(await ledgerEntries(ctx.prisma, { betId: settled.betId })).toEqual([
        expect.objectContaining({ type: 'CREDIT', amount: '25.500000' }),
      ]);
      expect(await playerScore(ctx.prisma, settled.playerId)).toBe('25.500000');
      expect(await isEventProcessed(ctx.prisma, rollback.eventId)).toBe(false);
    });
  });

  it('3. a failed player_scores update rolls back the credit and the bet as well', async () => {
    const earlier = settledEvent({ winAmount: '10.00' });
    await registerPlayersOf(ctx.prisma, earlier);
    await ctx.settled.handle(earlier);
    const event = settledEvent({ playerId: earlier.playerId, winAmount: '5.00' });

    await withIntegrationContext(
      { overrides: [{ provide: PlayerScoresRepository, useClass: FailingCreditRepository }] },
      async (failing) => {
        expect(sqlStateOf(await failureOf(failing.settled.handle(event)))).toBe(
          CHECK_VIOLATION_SQLSTATE,
        );
      },
    );

    expect(await findBet(ctx.prisma, event.betId)).toBeNull();
    expect(await ledgerEntries(ctx.prisma, { playerId: earlier.playerId })).toEqual([
      expect.objectContaining({ betId: earlier.betId, type: 'CREDIT', amount: '10.000000' }),
    ]);
    expect(await playerScore(ctx.prisma, earlier.playerId)).toBe('10.000000');
    expect(await isEventProcessed(ctx.prisma, event.eventId)).toBe(false);
  });

  it('4. the same eventId processed concurrently has a single business effect', async () => {
    const event = settledEvent();
    await registerPlayersOf(ctx.prisma, event);

    await withIntegrationContext(
      { overrides: [{ provide: BetsRepository, useClass: PausingBetsRepository }] },
      async (paused) => {
        const hold = (paused.get(BetsRepository) as PausingBetsRepository).holdNextLock();
        const first = paused.settled.handle(event);
        try {
          await lockTaken(hold, first);
          const second = paused.settled.handle(event);
          // Вторая доставка ждёт незафиксированную регистрацию того же eventId.
          await waitForBlockedSessions(ctx.prisma);
          hold.release();

          await expect(Promise.all([first, second])).resolves.toEqual([
            { outcome: 'processed' },
            { outcome: 'duplicate' },
          ]);
        } finally {
          hold.release();
        }
      },
    );

    expect(await countRows(ctx.prisma, 'processed_events')).toBe(1);
    expect(await ledgerEntries(ctx.prisma)).toEqual([
      expect.objectContaining({ eventId: event.eventId, type: 'CREDIT', amount: '25.500000' }),
    ]);
    expect(await playerScore(ctx.prisma, event.playerId)).toBe('25.500000');
  });

  it('5. two different settlements of one betId make a single transition to SETTLED', async () => {
    const first = settledEvent({ winAmount: '25.50' });
    const competitor = settledEvent({
      betId: first.betId,
      playerId: first.playerId,
      winAmount: '99.00',
      betVersion: 2,
    });
    await registerPlayersOf(ctx.prisma, first);

    await withIntegrationContext(
      { overrides: [{ provide: BetsRepository, useClass: PausingBetsRepository }] },
      async (paused) => {
        const hold = (paused.get(BetsRepository) as PausingBetsRepository).holdNextLock();
        const winner = paused.settled.handle(first);
        try {
          await lockTaken(hold, winner);
          const loser = paused.settled.handle(competitor);
          // Вставка той же ставки ждёт незафиксированную строку первой транзакции.
          await waitForBlockedSessions(ctx.prisma);
          hold.release();

          await expect(winner).resolves.toEqual({ outcome: 'processed' });
          // Конкурент увидел уже зафиксированный SETTLED и получил бизнес-конфликт.
          await expect(loser).rejects.toMatchObject({
            code: ErrorCode.INVALID_STATE_TRANSITION,
            category: 'conflict',
            details: { betId: first.betId, betStatus: 'SETTLED', eventType: 'bet.settled' },
          });
        } finally {
          hold.release();
        }
      },
    );

    expect(await findBet(ctx.prisma, first.betId)).toMatchObject({
      status: 'SETTLED',
      winAmount: '25.50000000',
      scoreAwarded: '25.500000',
      betVersion: 1,
    });
    expect(await ledgerEntries(ctx.prisma)).toEqual([
      expect.objectContaining({ eventId: first.eventId, type: 'CREDIT', amount: '25.500000' }),
    ]);
    expect(await playerScore(ctx.prisma, first.playerId)).toBe('25.500000');
    expect(await isEventProcessed(ctx.prisma, competitor.eventId)).toBe(false);
  });

  describe('6. settlement and rollback at the same time end in a serializable transition', () => {
    it('a rollback during an uncommitted settlement is retried and applied after it', async () => {
      const settled = settledEvent();
      const rollback = rollbackEvent(settled);
      await registerPlayersOf(ctx.prisma, settled);

      await withIntegrationContext(
        { overrides: [{ provide: BetsRepository, useClass: PausingBetsRepository }] },
        async (paused) => {
          const hold = (paused.get(BetsRepository) as PausingBetsRepository).holdNextLock();
          const settlement = paused.settled.handle(settled);
          try {
            await lockTaken(hold, settlement);
            // Незафиксированная ставка не видна rollback: сообщение уходит на retry (§9.4).
            await expect(paused.rollback.handle(rollback)).rejects.toMatchObject({
              code: ErrorCode.BET_NOT_FOUND,
              category: 'retryable',
            });
            expect(await isEventProcessed(ctx.prisma, rollback.eventId)).toBe(false);
            hold.release();
            await expect(settlement).resolves.toEqual({ outcome: 'processed' });
          } finally {
            hold.release();
          }
        },
      );

      // Повтор rollback после COMMIT settlement — порядок settlement → rollback.
      await expect(ctx.rollback.handle(rollback)).resolves.toEqual({ outcome: 'processed' });
      expect(await findBet(ctx.prisma, settled.betId)).toMatchObject({
        status: 'ROLLED_BACK',
        betVersion: 2,
      });
      expect(await ledgerEntries(ctx.prisma, { betId: settled.betId })).toEqual([
        expect.objectContaining({ type: 'CREDIT', amount: '25.500000' }),
        expect.objectContaining({ type: 'DEBIT', amount: '25.500000' }),
      ]);
      expect(await playerScore(ctx.prisma, settled.playerId)).toBe('0.000000');
    });

    it('a settlement during an uncommitted rollback waits for it and sees ROLLED_BACK', async () => {
      const settled = settledEvent();
      await registerPlayersOf(ctx.prisma, settled);
      await ctx.settled.handle(settled);
      const rollback = rollbackEvent(settled);
      const lateSettlement = settledEvent({
        betId: settled.betId,
        playerId: settled.playerId,
        betVersion: 3,
      });

      await withIntegrationContext(
        { overrides: [{ provide: BetsRepository, useClass: PausingBetsRepository }] },
        async (paused) => {
          const hold = (paused.get(BetsRepository) as PausingBetsRepository).holdNextLock();
          const rollingBack = paused.rollback.handle(rollback);
          try {
            await lockTaken(hold, rollingBack);
            const settlement = paused.settled.handle(lateSettlement);
            // Settlement ждёт блокировку строки ставки, которую держит rollback.
            await waitForBlockedSessions(ctx.prisma);
            hold.release();

            await expect(rollingBack).resolves.toEqual({ outcome: 'processed' });
            await expect(settlement).rejects.toMatchObject({
              code: ErrorCode.INVALID_STATE_TRANSITION,
              details: { betStatus: 'ROLLED_BACK', eventType: 'bet.settled' },
            });
          } finally {
            hold.release();
          }
        },
      );

      expect(await findBet(ctx.prisma, settled.betId)).toMatchObject({
        status: 'ROLLED_BACK',
        betVersion: 2,
      });
      expect(await ledgerEntries(ctx.prisma, { betId: settled.betId })).toHaveLength(2);
      expect(await playerScore(ctx.prisma, settled.playerId)).toBe('0.000000');
      expect(await isEventProcessed(ctx.prisma, lateSettlement.eventId)).toBe(false);
    });
  });

  it('7. two different settlements of one player are both added up', async () => {
    const first = settledEvent({ winAmount: '25.50' });
    const second = settledEvent({ playerId: first.playerId, winAmount: '74.50' });
    await registerPlayersOf(ctx.prisma, first);

    await withIntegrationContext(
      { overrides: [{ provide: PlayerScoresRepository, useClass: PausingPlayerScoresRepository }] },
      async (paused) => {
        const scores = paused.get(PlayerScoresRepository) as PausingPlayerScoresRepository;
        const hold = scores.holdNextCredit();
        const crediting = paused.settled.handle(first);
        try {
          await lockTaken(hold, crediting);
          const concurrent = paused.settled.handle(second);
          // Второе начисление ждёт строку счёта игрока, изменённую первой транзакцией.
          await waitForBlockedSessions(ctx.prisma);
          hold.release();

          await expect(Promise.all([crediting, concurrent])).resolves.toEqual([
            { outcome: 'processed' },
            { outcome: 'processed' },
          ]);
        } finally {
          hold.release();
        }
      },
    );

    expect(await playerScore(ctx.prisma, first.playerId)).toBe('100.000000');
    expect(await ledgerEntries(ctx.prisma, { playerId: first.playerId })).toHaveLength(2);
  });

  it('8. a redelivery after a successful COMMIT does not change the balance', async () => {
    const settled = settledEvent();
    await registerPlayersOf(ctx.prisma, settled);
    await ctx.settled.handle(settled);
    const betAfterSettlement = await betRow(settled.betId);

    await expect(ctx.settled.handle(settled)).resolves.toEqual({ outcome: 'duplicate' });
    expect(await betRow(settled.betId)).toEqual(betAfterSettlement);
    expect(await playerScore(ctx.prisma, settled.playerId)).toBe('25.500000');
    expect(await countRows(ctx.prisma, 'score_ledger')).toBe(1);

    const rollback = rollbackEvent(settled);
    await ctx.rollback.handle(rollback);
    const betAfterRollback = await betRow(settled.betId);

    await expect(ctx.rollback.handle(rollback)).resolves.toEqual({ outcome: 'duplicate' });
    expect(await betRow(settled.betId)).toEqual(betAfterRollback);
    expect(await playerScore(ctx.prisma, settled.playerId)).toBe('0.000000');
    expect(await countRows(ctx.prisma, 'score_ledger')).toBe(2);
    expect(await countRows(ctx.prisma, 'processed_events')).toBe(2);
  });

  describe('9. a rate change', () => {
    afterEach(async () => {
      // Версии курсов, зарегистрированные тестом, не должны влиять на следующие тесты.
      await removeTestRateSnapshots(ctx.prisma);
    });

    /**
     * Новая версия курсов (§28.2): другой курс EUR с более поздним effective_from. Набор валют и
     * их точность те же, что в .env.test.
     */
    function newRatesFrom(effectiveFrom: string): Record<string, string> {
      return {
        CURRENCY_RATES_USD: 'USD:1,EUR:2,THB:0.031,BTC:95000',
        CURRENCY_SCALES: 'USD:2,EUR:2,THB:2,BTC:8',
        CURRENCY_RATES_EFFECTIVE_FROM: effectiveFrom,
      };
    }

    it('a rollback after a rate change debits the stored amount', async () => {
      const settled = settledEvent({
        currency: 'EUR',
        winAmount: '100.00',
        settledAt: '2026-06-01T00:00:00.000Z',
        occurredAt: '2026-06-01T00:00:01.000Z',
      });
      await registerPlayersOf(ctx.prisma, settled);
      await ctx.settled.handle(settled); // EUR 1.08 → 108 очков

      await withIntegrationContext(
        { env: newRatesFrom('2026-07-01T00:00:00.000Z') },
        async (newRates) => {
          // Новый курс действительно действует для ставок, рассчитанных после effective_from.
          const fresh = settledEvent({ currency: 'EUR', winAmount: '100.00' });
          await registerPlayersOf(ctx.prisma, fresh);
          await newRates.settled.handle(fresh);
          expect(await findBet(ctx.prisma, fresh.betId)).toMatchObject({
            exchangeRateUsd: '2.0000000000',
            scoreAwarded: '200.000000',
            rateConfigVersion: newRates.rates.configured.rateConfigVersion,
          });

          await expect(newRates.rollback.handle(rollbackEvent(settled))).resolves.toEqual({
            outcome: 'processed',
          });
        },
      );

      expect(await ledgerEntries(ctx.prisma, { betId: settled.betId })).toEqual([
        expect.objectContaining({ type: 'CREDIT', amount: '108.000000' }),
        expect.objectContaining({ type: 'DEBIT', amount: '108.000000' }),
      ]);
      expect(await findBet(ctx.prisma, settled.betId)).toMatchObject({
        rateConfigVersion: defaultRateConfigVersion(),
      });
      expect(await playerScore(ctx.prisma, settled.playerId)).toBe('0.000000');
    });

    // §28.3, §28.4: курс берётся из snapshot, действовавшего на settledAt, а не на момент
    // обработки: событие, доставленное после смены курсов, считается по прежней версии.
    it('a settlement delivered late uses the rate version in force at its settledAt', async () => {
      const effectiveFrom = '2026-07-01T00:00:00.000Z';
      const playerId = await createTestUser(ctx.prisma);
      const late = settledEvent({
        playerId,
        currency: 'EUR',
        winAmount: '100.00',
        settledAt: '2026-06-30T23:59:59.999Z',
        occurredAt: '2026-06-30T23:59:59.999Z',
      });
      const atBoundary = settledEvent({
        playerId,
        currency: 'EUR',
        winAmount: '100.00',
        settledAt: effectiveFrom,
        occurredAt: effectiveFrom,
      });

      await withIntegrationContext({ env: newRatesFrom(effectiveFrom) }, async (newRates) => {
        const newVersion = newRates.rates.configured.rateConfigVersion;
        expect(newVersion).not.toBe(defaultRateConfigVersion());

        // Обе ставки обрабатывает процесс, который уже зарегистрировал новую версию курсов.
        await newRates.settled.handle(late);
        await newRates.settled.handle(atBoundary);

        expect(await findBet(ctx.prisma, late.betId)).toMatchObject({
          exchangeRateUsd: '1.0800000000',
          scoreAwarded: '108.000000',
          rateConfigVersion: defaultRateConfigVersion(),
        });
        // effective_from включительно: ставка, рассчитанная в этот момент, — по новой версии.
        expect(await findBet(ctx.prisma, atBoundary.betId)).toMatchObject({
          exchangeRateUsd: '2.0000000000',
          scoreAwarded: '200.000000',
          rateConfigVersion: newVersion,
        });
      });
      expect(await playerScore(ctx.prisma, playerId)).toBe('308.000000');
    });

    it('a settlement before every registered rate version is rejected as permanent', async () => {
      const event = settledEvent({
        currency: 'EUR',
        settledAt: '2019-12-31T23:59:59.000Z',
        occurredAt: '2019-12-31T23:59:59.000Z',
      });
      await registerPlayersOf(ctx.prisma, event);

      await expect(ctx.settled.handle(event)).rejects.toMatchObject({
        code: ErrorCode.RATE_SNAPSHOT_NOT_FOUND,
        category: 'permanent',
      });
      expect(await findBet(ctx.prisma, event.betId)).toBeNull();
      expect(await isEventProcessed(ctx.prisma, event.eventId)).toBe(false);
      expect(await playerScore(ctx.prisma, event.playerId)).toBe('0.000000');
    });
  });

  it('10. an insufficient balance at DEBIT rolls back the whole transaction', async () => {
    const settled = settledEvent();
    await registerPlayersOf(ctx.prisma, settled);
    await ctx.settled.handle(settled);
    // В нормальной работе счёт не бывает меньше начисления ставки: состояние создаётся вручную.
    await setPlayerScore(ctx.prisma, settled.playerId, '10.000000');
    const rollback = rollbackEvent(settled);

    await expect(ctx.rollback.handle(rollback)).rejects.toMatchObject({
      code: ErrorCode.SCORE_INVARIANT_VIOLATION,
      category: 'permanent',
    });

    expect(await findBet(ctx.prisma, settled.betId)).toMatchObject({
      status: 'SETTLED',
      betVersion: 1,
    });
    expect(await ledgerEntries(ctx.prisma, { betId: settled.betId })).toEqual([
      expect.objectContaining({ type: 'CREDIT' }),
    ]);
    expect(await playerScore(ctx.prisma, settled.playerId)).toBe('10.000000');
    expect(await isEventProcessed(ctx.prisma, rollback.eventId)).toBe(false);

    // Вернуть проекцию к журналу: проверка инварианта после теста относится к коду, а не к подготовке.
    await setPlayerScore(ctx.prisma, settled.playerId, '25.500000');
  });

  /** Строка ставки целиком, включая updated_at, — чтобы увидеть любое изменение. */
  async function betRow(betId: string): Promise<Record<string, unknown>> {
    const rows = await ctx.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT row_to_json(b)::text AS row FROM bets b WHERE bet_id = ${betId}::uuid
    `;
    return rows[0] ?? {};
  }
});
