import Decimal from 'decimal.js';

import { ErrorCode } from '../../../apps/api/src/common/exceptions/error-codes';
import type { TransactionClient } from '../../../apps/api/src/infrastructure/database/transaction-runner.service';
import type { BetsRepository } from '../../../apps/api/src/modules/bets/bets.repository';
import { BetsService } from '../../../apps/api/src/modules/bets/bets.service';
import type { BetEntity } from '../../../apps/api/src/modules/bets/entities/bet.entity';
import { BetStatus } from '../../../apps/api/src/modules/bets/enums/bet-status.enum';
import { LedgerEntryType } from '../../../apps/api/src/modules/bets/enums/ledger-entry-type.enum';
import type { PlayerScoresRepository } from '../../../apps/api/src/modules/bets/player-scores.repository';
import type { PlayersRepository } from '../../../apps/api/src/modules/bets/players.repository';
import type { ScoreLedgerRepository } from '../../../apps/api/src/modules/bets/score-ledger.repository';
import type {
  AppliedRate,
  CurrencyRateSnapshotService,
} from '../../../apps/api/src/modules/scoring/currency-rate-snapshot.service';
import { RateSnapshotNotFoundError } from '../../../apps/api/src/modules/scoring/rate-snapshot.errors';
import { ScoringService } from '../../../apps/api/src/modules/scoring/scoring.service';

const tx = { name: 'transaction' } as unknown as TransactionClient;
const BET_ID = '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01';
const PLAYER = '550e8400-e29b-41d4-a716-446655440000';
const OTHER_PLAYER = '550e8400-e29b-41d4-a716-446655440001';
const APPLIED_EVENT_ID = '0b9c4c1e-1e7a-4f0e-9a51-5b7f1f1f0001';

function settledBet(overrides: Partial<BetEntity> = {}): BetEntity {
  return {
    betId: BET_ID,
    playerId: PLAYER,
    currency: 'EUR',
    stake: '50.00000000',
    winAmount: '70.50000000',
    exchangeRateUsd: '1.0800000000',
    rateConfigVersion: 'rates-v1',
    scoreAwarded: '76.140000',
    status: BetStatus.SETTLED,
    betVersion: 1,
    settledAt: new Date('2026-12-10T10:00:00.000Z'),
    ...overrides,
  };
}

function pendingBet(overrides: Partial<BetEntity> = {}): BetEntity {
  return settledBet({
    status: BetStatus.PENDING,
    exchangeRateUsd: null,
    rateConfigVersion: null,
    scoreAwarded: null,
    settledAt: null,
    ...overrides,
  });
}

/**
 * Бизнес-шаги BetsService с подменёнными репозиториями (§9, §21.3–21.4, §27.5):
 * порядок операций в одной транзакции, строгая последовательность версий, игрок PLAYER,
 * курс snapshot на settledAt и сумма компенсации при rollback.
 */
describe('BetsService', () => {
  let calls: string[];
  let bets: jest.Mocked<BetsRepository>;
  let ledger: jest.Mocked<ScoreLedgerRepository>;
  let scores: jest.Mocked<PlayerScoresRepository>;
  let players: jest.Mocked<PlayersRepository>;
  let rates: { findRate: jest.Mock<Promise<AppliedRate>, [TransactionClient, string, Date]> };
  let service: BetsService;

  beforeEach(() => {
    calls = [];
    const track =
      <T>(name: string, result?: T) =>
      (..._args: unknown[]) => {
        calls.push(name);
        return Promise.resolve(result as T);
      };
    bets = {
      insertPending: jest.fn(track('bets.insertPending')),
      findByIdForUpdate: jest.fn(track('bets.findByIdForUpdate')),
      findEventIdOfVersion: jest.fn(track('bets.findEventIdOfVersion', APPLIED_EVENT_ID)),
      markSettled: jest.fn(track('bets.markSettled')),
      markRolledBack: jest.fn(track('bets.markRolledBack')),
    } as unknown as jest.Mocked<BetsRepository>;
    ledger = {
      insert: jest.fn(track('ledger.insert')),
    } as unknown as jest.Mocked<ScoreLedgerRepository>;
    scores = {
      credit: jest.fn(track('scores.credit')),
      debit: jest.fn(track('scores.debit')),
    } as unknown as jest.Mocked<PlayerScoresRepository>;
    players = {
      isPlayer: jest.fn(track('players.isPlayer', true)),
    } as unknown as jest.Mocked<PlayersRepository>;
    rates = {
      findRate: jest.fn((..._args: [TransactionClient, string, Date]) => {
        calls.push('rates.findRate');
        return Promise.resolve({ rateToUsd: new Decimal('1.08'), rateConfigVersion: 'rates-v1' });
      }),
    };
    service = new BetsService(
      bets,
      ledger,
      scores,
      players,
      rates as unknown as CurrencyRateSnapshotService,
      new ScoringService(),
    );
  });

  describe('settle', () => {
    const command = {
      eventId: 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e',
      betVersion: 1,
      betId: BET_ID,
      playerId: PLAYER,
      currency: 'EUR',
      stake: '50.00',
      // Чистый выигрыш: ставка 50.00 из него не вычитается.
      winAmount: '70.50',
      settledAt: '2026-12-10T10:00:00.000Z',
    };

    beforeEach(() => {
      bets.findByIdForUpdate.mockImplementation(() => {
        calls.push('bets.findByIdForUpdate');
        return Promise.resolve(pendingBet());
      });
    });

    it('checks the player, locks the bet, takes the snapshot rate at settledAt and credits net winnings', async () => {
      await expect(service.settle(tx, command)).resolves.toEqual({
        betId: BET_ID,
        playerId: PLAYER,
        exchangeRateUsd: '1.08',
        rateConfigVersion: 'rates-v1',
        // 70.50 × 1.08: ставка не вычитается повторно.
        scoreAwarded: '76.140000',
      });

      expect(calls).toEqual([
        'players.isPlayer',
        'bets.insertPending',
        'bets.findByIdForUpdate',
        'rates.findRate',
        'bets.markSettled',
        'ledger.insert',
        'scores.credit',
      ]);
      expect(players.isPlayer).toHaveBeenCalledWith(tx, PLAYER);
      expect(bets.insertPending).toHaveBeenCalledWith(tx, {
        betId: BET_ID,
        playerId: PLAYER,
        currency: 'EUR',
        stake: '50.00',
        winAmount: '70.50',
        betVersion: 1,
      });
      // Курс — в той же транзакции, по моменту расчёта ставки, а не по времени обработки.
      expect(rates.findRate).toHaveBeenCalledWith(tx, 'EUR', new Date(command.settledAt));
      expect(bets.markSettled).toHaveBeenCalledWith(tx, {
        betId: BET_ID,
        betVersion: 1,
        exchangeRateUsd: '1.08',
        rateConfigVersion: 'rates-v1',
        scoreAwarded: '76.140000',
        settledAt: command.settledAt,
      });
      expect(ledger.insert).toHaveBeenCalledWith(tx, {
        playerId: PLAYER,
        betId: BET_ID,
        eventId: command.eventId,
        type: LedgerEntryType.CREDIT,
        amount: '76.140000',
      });
      expect(scores.credit).toHaveBeenCalledWith(tx, PLAYER, '76.140000');
    });

    it('credits zero points for a zero net win', async () => {
      await expect(service.settle(tx, { ...command, winAmount: '0' })).resolves.toMatchObject({
        scoreAwarded: '0.000000',
      });
    });

    it('refuses an unknown or non-PLAYER user before creating the bet', async () => {
      players.isPlayer.mockResolvedValue(false);

      await expect(service.settle(tx, command)).rejects.toMatchObject({
        code: ErrorCode.PLAYER_NOT_FOUND,
        category: 'permanent',
      });
      expect(bets.insertPending).not.toHaveBeenCalled();
      expect(scores.credit).not.toHaveBeenCalled();
    });

    it('waits for the previous version: a settlement with betVersion 2 of a new bet is a gap', async () => {
      await expect(service.settle(tx, { ...command, betVersion: 2 })).rejects.toMatchObject({
        code: ErrorCode.BET_VERSION_GAP,
        category: 'retryable',
      });
      expect(rates.findRate).not.toHaveBeenCalled();
      expect(bets.markSettled).not.toHaveBeenCalled();
    });

    it('reports a second settlement of the same version as a version conflict with the applied event', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet());

      await expect(service.settle(tx, command)).rejects.toMatchObject({
        code: ErrorCode.BET_VERSION_CONFLICT,
        details: { appliedEventId: APPLIED_EVENT_ID, appliedVersion: 1 },
      });
      expect(bets.findEventIdOfVersion).toHaveBeenCalledWith(tx, BET_ID, 1, command.eventId);
      expect(ledger.insert).not.toHaveBeenCalled();
    });

    it('does not award anything to an already settled bet', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet());

      await expect(service.settle(tx, { ...command, betVersion: 2 })).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE_TRANSITION,
      });
      expect(bets.markSettled).not.toHaveBeenCalled();
      expect(scores.credit).not.toHaveBeenCalled();
    });

    it('reports a settlement of another player bet as a player mismatch', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet());

      await expect(
        service.settle(tx, { ...command, playerId: OTHER_PLAYER, betVersion: 2 }),
      ).rejects.toMatchObject({ code: ErrorCode.PLAYER_MISMATCH });
    });

    it('propagates a missing rate snapshot as a permanent error, without writes', async () => {
      rates.findRate.mockRejectedValue(
        new RateSnapshotNotFoundError('EUR', new Date(command.settledAt), null),
      );

      await expect(service.settle(tx, command)).rejects.toMatchObject({
        code: ErrorCode.RATE_SNAPSHOT_NOT_FOUND,
        category: 'permanent',
      });
      expect(bets.markSettled).not.toHaveBeenCalled();
      expect(ledger.insert).not.toHaveBeenCalled();
    });
  });

  describe('rollback compensation', () => {
    const command = {
      eventId: '9c31b7e3-56d0-4db6-9a20-6a8bdb9a0021',
      betVersion: 2,
      betId: BET_ID,
      playerId: PLAYER,
    };

    it('debits exactly the stored score_awarded and stores the new betVersion', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet());

      await expect(service.rollback(tx, command)).resolves.toEqual({
        betId: BET_ID,
        playerId: PLAYER,
        scoreDebited: '76.140000',
      });

      expect(calls).toEqual([
        'players.isPlayer',
        'ledger.insert',
        'scores.debit',
        'bets.markRolledBack',
      ]);
      expect(ledger.insert).toHaveBeenCalledWith(tx, {
        playerId: PLAYER,
        betId: BET_ID,
        eventId: command.eventId,
        type: LedgerEntryType.DEBIT,
        amount: '76.140000',
      });
      expect(scores.debit).toHaveBeenCalledWith(tx, PLAYER, '76.140000');
      expect(bets.markRolledBack).toHaveBeenCalledWith(tx, BET_ID, 2);
    });

    it('does not ask for a rate: the stored amount is debited, not a recalculated one', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet({ scoreAwarded: '0.000001' }));

      await service.rollback(tx, command);

      expect(rates.findRate).not.toHaveBeenCalled();
      expect(scores.debit).toHaveBeenCalledWith(tx, PLAYER, '0.000001');
    });

    it('reports a not yet settled bet as retryable BET_NOT_FOUND', async () => {
      bets.findByIdForUpdate.mockResolvedValue(null);

      await expect(service.rollback(tx, command)).rejects.toMatchObject({
        code: ErrorCode.BET_NOT_FOUND,
        category: 'retryable',
      });
      expect(ledger.insert).not.toHaveBeenCalled();
    });

    it('refuses a rollback for a user that is not a PLAYER', async () => {
      players.isPlayer.mockResolvedValue(false);

      await expect(service.rollback(tx, command)).rejects.toMatchObject({
        code: ErrorCode.PLAYER_NOT_FOUND,
      });
      expect(bets.findByIdForUpdate).not.toHaveBeenCalled();
    });

    it.each([
      ['a gap (v4 after v1)', settledBet(), 4, ErrorCode.BET_VERSION_GAP],
      [
        'a repeated rollback with another eventId',
        settledBet({ status: BetStatus.ROLLED_BACK, betVersion: 2 }),
        2,
        ErrorCode.BET_VERSION_CONFLICT,
      ],
      [
        'a stale version',
        settledBet({ status: BetStatus.ROLLED_BACK, betVersion: 2 }),
        1,
        ErrorCode.STALE_BET_VERSION,
      ],
      [
        'a rollback of a rolled back bet with the next version',
        settledBet({ status: BetStatus.ROLLED_BACK, betVersion: 2 }),
        3,
        ErrorCode.INVALID_STATE_TRANSITION,
      ],
    ])('does not debit on %s', async (_case, current, betVersion, code) => {
      bets.findByIdForUpdate.mockResolvedValue(current);

      await expect(service.rollback(tx, { ...command, betVersion })).rejects.toMatchObject({
        code,
      });
      expect(ledger.insert).not.toHaveBeenCalled();
      expect(scores.debit).not.toHaveBeenCalled();
      expect(bets.markRolledBack).not.toHaveBeenCalled();
    });

    it('checks the player before the version: a mismatch wins over a stale version', async () => {
      bets.findByIdForUpdate.mockResolvedValue(
        settledBet({ status: BetStatus.ROLLED_BACK, betVersion: 2 }),
      );

      await expect(
        service.rollback(tx, { ...command, playerId: OTHER_PLAYER, betVersion: 1 }),
      ).rejects.toMatchObject({ code: ErrorCode.PLAYER_MISMATCH });
    });

    it('stops if the debit is rejected, before marking the bet', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet());
      scores.debit.mockRejectedValue(new Error('insufficient balance'));

      await expect(service.rollback(tx, command)).rejects.toThrow('insufficient balance');
      expect(bets.markRolledBack).not.toHaveBeenCalled();
    });
  });
});
