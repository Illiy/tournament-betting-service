import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import { BetNotFoundError } from '../../common/exceptions/event-processing.exceptions';
import { ScoringService } from '../scoring/scoring.service';
import { BetsRepository } from './bets.repository';
import { assertCanRollback, assertCanSettle, versionGap } from './entities/bet-transitions';
import { LedgerEntryType } from './enums/ledger-entry-type.enum';
import { PlayerScoresRepository } from './player-scores.repository';
import { ScoreLedgerRepository } from './score-ledger.repository';

export interface SettleBetCommand {
  eventId: string;
  eventVersion: number;
  betId: string;
  playerId: string;
  currency: string;
  stake: string;
  winAmount: string;
  settledAt: string;
}

export interface RollbackBetCommand {
  eventId: string;
  eventVersion: number;
  betId: string;
  playerId: string;
}

export interface SettlementResult {
  betId: string;
  playerId: string;
  exchangeRateUsd: string;
  scoreAwarded: string;
}

export interface RollbackResult {
  betId: string;
  playerId: string;
  scoreDebited: string;
}

/**
 * Бизнес-операции над ставкой. Каждый метод получает транзакцию вызывающего кода
 * и выполняет все изменения через один и тот же transaction client (§21.12).
 *
 * Порядок блокировок одинаков во всех операциях (§21.6):
 * processed_events → строка ставки → строка счёта игрока.
 */
@Injectable()
export class BetsService {
  constructor(
    private readonly bets: BetsRepository,
    private readonly ledger: ScoreLedgerRepository,
    private readonly playerScores: PlayerScoresRepository,
    private readonly scoring: ScoringService,
    @InjectPinoLogger(BetsService.name) private readonly logger: PinoLogger,
  ) {}

  /** Шаги 2–8 алгоритма settlement (§9.1, §21.3). */
  async settle(tx: TransactionClient, command: SettleBetCommand): Promise<SettlementResult> {
    // FOR UPDATE не блокирует отсутствующую строку: сначала создаём её, затем блокируем.
    await this.bets.insertPending(tx, {
      betId: command.betId,
      playerId: command.playerId,
      currency: command.currency,
      stake: command.stake,
      winAmount: command.winAmount,
      eventVersion: command.eventVersion,
    });

    const bet = await this.bets.findByIdForUpdate(tx, command.betId);
    if (!bet) {
      throw new Error(`Bet ${command.betId} must exist after INSERT ... ON CONFLICT`);
    }
    assertCanSettle(bet, command);

    const calculation = this.scoring.calculate(command.currency, command.winAmount);

    await this.bets.markSettled(tx, {
      betId: command.betId,
      exchangeRateUsd: calculation.exchangeRateUsd,
      scoreAwarded: calculation.score,
      settledAt: command.settledAt,
    });
    await this.ledger.insert(tx, {
      playerId: command.playerId,
      betId: command.betId,
      eventId: command.eventId,
      type: LedgerEntryType.CREDIT,
      amount: calculation.score,
    });
    await this.playerScores.credit(tx, command.playerId, calculation.score);

    return {
      betId: command.betId,
      playerId: command.playerId,
      exchangeRateUsd: calculation.exchangeRateUsd,
      scoreAwarded: calculation.score,
    };
  }

  /**
   * Шаги 2–7 алгоритма rollback (§9.2, §21.4). Списывается сохранённое
   * score_awarded — без пересчёта по текущему курсу (§3.2, §7.4).
   */
  async rollback(tx: TransactionClient, command: RollbackBetCommand): Promise<RollbackResult> {
    const bet = await this.bets.findByIdForUpdate(tx, command.betId);
    if (!bet) {
      // Settlement ещё не применён: событие не теряется, а уходит на ограниченный retry (§9.4).
      throw new BetNotFoundError(command.betId);
    }
    assertCanRollback(bet, command);

    const gap = versionGap(bet, command);
    if (gap > 0) {
      this.logger.warn(
        {
          betId: bet.betId,
          appliedVersion: bet.eventVersion,
          eventVersion: command.eventVersion,
          missingVersions: gap,
        },
        'Event version gap detected',
      );
    }

    if (bet.scoreAwarded === null) {
      throw new Error(`Settled bet ${bet.betId} has no score_awarded`);
    }
    const amount = bet.scoreAwarded;

    await this.ledger.insert(tx, {
      playerId: bet.playerId,
      betId: bet.betId,
      eventId: command.eventId,
      type: LedgerEntryType.DEBIT,
      amount,
    });
    await this.playerScores.debit(tx, bet.playerId, amount);
    await this.bets.markRolledBack(tx, bet.betId, command.eventVersion);

    return { betId: bet.betId, playerId: bet.playerId, scoreDebited: amount };
  }
}
