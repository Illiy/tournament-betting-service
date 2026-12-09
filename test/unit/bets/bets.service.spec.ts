import type { PinoLogger } from 'nestjs-pino';

import { ErrorCode } from '../../../src/common/exceptions/error-codes';
import type { TransactionClient } from '../../../src/infrastructure/database/transaction-runner.service';
import type { BetsRepository } from '../../../src/modules/bets/bets.repository';
import { BetsService } from '../../../src/modules/bets/bets.service';
import type { BetEntity } from '../../../src/modules/bets/entities/bet.entity';
import { BetStatus } from '../../../src/modules/bets/enums/bet-status.enum';
import { LedgerEntryType } from '../../../src/modules/bets/enums/ledger-entry-type.enum';
import type { PlayerScoresRepository } from '../../../src/modules/bets/player-scores.repository';
import type { ScoreLedgerRepository } from '../../../src/modules/bets/score-ledger.repository';
import { CurrencyConverterService } from '../../../src/modules/scoring/currency-converter.service';
import { ScoringService } from '../../../src/modules/scoring/scoring.service';
import { unitConfig } from '../../support/unit';

const tx = { name: 'transaction' } as unknown as TransactionClient;
const BET_ID = '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01';
const PLAYER = '550e8400-e29b-41d4-a716-446655440000';

function settledBet(overrides: Partial<BetEntity> = {}): BetEntity {
  return {
    betId: BET_ID,
    playerId: PLAYER,
    currency: 'EUR',
    stake: '50.00000000',
    winAmount: '100.00000000',
    exchangeRateUsd: '1.0800000000',
    scoreAwarded: '108.000000',
    status: BetStatus.SETTLED,
    eventVersion: 1,
    settledAt: new Date('2026-12-10T10:00:00.000Z'),
    ...overrides,
  };
}

/**
 * Бизнес-шаги BetsService с подменёнными репозиториями (§9, §12.1):
 * порядок операций в одной транзакции и сумма компенсации при rollback.
 */
describe('BetsService', () => {
  let calls: string[];
  let bets: jest.Mocked<BetsRepository>;
  let ledger: jest.Mocked<ScoreLedgerRepository>;
  let scores: jest.Mocked<PlayerScoresRepository>;
  let logger: { warn: jest.Mock };

  function service(rates = 'USD:1,EUR:1.08,THB:0.031'): BetsService {
    const scoring = new ScoringService(
      new CurrencyConverterService(unitConfig({ CURRENCY_RATES_USD: rates })),
    );
    return new BetsService(bets, ledger, scores, scoring, logger as unknown as PinoLogger);
  }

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
    logger = { warn: jest.fn() };
  });

  describe('settle', () => {
    const command = {
      eventId: 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e',
      eventVersion: 1,
      betId: BET_ID,
      playerId: PLAYER,
      currency: 'EUR',
      stake: '50.00',
      winAmount: '100.00',
      settledAt: '2026-12-10T10:00:00.000Z',
    };

    it('creates, locks, settles the bet, appends a CREDIT and increments the score in one transaction', async () => {
      bets.findByIdForUpdate.mockImplementation(() => {
        calls.push('bets.findByIdForUpdate');
        return Promise.resolve(
          settledBet({
            status: BetStatus.PENDING,
            exchangeRateUsd: null,
            scoreAwarded: null,
            settledAt: null,
          }),
        );
      });

      await expect(service().settle(tx, command)).resolves.toEqual({
        betId: BET_ID,
        playerId: PLAYER,
        exchangeRateUsd: '1.08',
        scoreAwarded: '108.000000',
      });

      expect(calls).toEqual([
        'bets.insertPending',
        'bets.findByIdForUpdate',
        'bets.markSettled',
        'ledger.insert',
        'scores.credit',
      ]);
      expect(bets.markSettled).toHaveBeenCalledWith(tx, {
        betId: BET_ID,
        exchangeRateUsd: '1.08',
        scoreAwarded: '108.000000',
        settledAt: command.settledAt,
      });
      expect(ledger.insert).toHaveBeenCalledWith(tx, {
        playerId: PLAYER,
        betId: BET_ID,
        eventId: command.eventId,
        type: LedgerEntryType.CREDIT,
        amount: '108.000000',
      });
      expect(scores.credit).toHaveBeenCalledWith(tx, PLAYER, '108.000000');
    });

    it('does not award anything to an already settled bet', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet());

      await expect(service().settle(tx, { ...command, eventVersion: 2 })).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE_TRANSITION,
      });
      expect(bets.markSettled).not.toHaveBeenCalled();
      expect(ledger.insert).not.toHaveBeenCalled();
      expect(scores.credit).not.toHaveBeenCalled();
    });
  });

  describe('rollback compensation', () => {
    const command = {
      eventId: '9c31b7e3-56d0-4db6-9a20-6a8bdb9a0021',
      eventVersion: 2,
      betId: BET_ID,
      playerId: PLAYER,
    };

    it('debits exactly the stored score_awarded', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet());

      await expect(service().rollback(tx, command)).resolves.toEqual({
        betId: BET_ID,
        playerId: PLAYER,
        scoreDebited: '108.000000',
      });

      expect(calls).toEqual(['ledger.insert', 'scores.debit', 'bets.markRolledBack']);
      expect(ledger.insert).toHaveBeenCalledWith(tx, {
        playerId: PLAYER,
        betId: BET_ID,
        eventId: command.eventId,
        type: LedgerEntryType.DEBIT,
        amount: '108.000000',
      });
      expect(scores.debit).toHaveBeenCalledWith(tx, PLAYER, '108.000000');
      expect(bets.markRolledBack).toHaveBeenCalledWith(tx, BET_ID, 2);
    });

    it('does not recalculate the amount with the current rate', async () => {
      // Курс EUR изменился с 1.08 на 2, а списывается сохранённое значение.
      bets.findByIdForUpdate.mockResolvedValue(settledBet());

      await service('USD:1,EUR:2').rollback(tx, command);

      expect(scores.debit).toHaveBeenCalledWith(tx, PLAYER, '108.000000');
    });

    it('works even if the currency was removed from the configuration', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet());

      await expect(service('USD:1').rollback(tx, command)).resolves.toMatchObject({
        scoreDebited: '108.000000',
      });
    });

    it('takes the player and the amount from the stored bet, not from the event', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet({ scoreAwarded: '0.000001' }));

      await service().rollback(tx, command);

      expect(scores.debit).toHaveBeenCalledWith(tx, PLAYER, '0.000001');
    });

    it('reports a not yet settled bet as retryable BET_NOT_FOUND', async () => {
      bets.findByIdForUpdate.mockResolvedValue(null);

      await expect(service().rollback(tx, command)).rejects.toMatchObject({
        code: ErrorCode.BET_NOT_FOUND,
        category: 'retryable',
      });
      expect(ledger.insert).not.toHaveBeenCalled();
    });

    it('does not debit a bet that is already rolled back', async () => {
      bets.findByIdForUpdate.mockResolvedValue(
        settledBet({ status: BetStatus.ROLLED_BACK, eventVersion: 2 }),
      );

      await expect(service().rollback(tx, { ...command, eventVersion: 3 })).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE_TRANSITION,
      });
      expect(ledger.insert).not.toHaveBeenCalled();
      expect(scores.debit).not.toHaveBeenCalled();
    });

    it('logs a version gap but still applies the rollback', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet());

      await service().rollback(tx, { ...command, eventVersion: 4 });

      expect(logger.warn).toHaveBeenCalledWith(
        { betId: BET_ID, appliedVersion: 1, eventVersion: 4, missingVersions: 2 },
        'Event version gap detected',
      );
      expect(bets.markRolledBack).toHaveBeenCalledWith(tx, BET_ID, 4);
    });

    it('stops if the debit is rejected, before marking the bet', async () => {
      bets.findByIdForUpdate.mockResolvedValue(settledBet());
      scores.debit.mockRejectedValue(new Error('insufficient balance'));

      await expect(service().rollback(tx, command)).rejects.toThrow('insufficient balance');
      expect(bets.markRolledBack).not.toHaveBeenCalled();
    });
  });
});
