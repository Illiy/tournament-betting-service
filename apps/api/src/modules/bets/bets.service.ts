import { Injectable } from '@nestjs/common';

import {
  BetNotFoundError,
  PlayerNotFoundError,
} from '../../common/exceptions/event-processing.exceptions';
import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import { CurrencyRateSnapshotService } from '../scoring/currency-rate-snapshot.service';
import { ScoringService } from '../scoring/scoring.service';
import { BetsRepository } from './bets.repository';
import type { BetEntity } from './entities/bet.entity';
import {
  assertCanRollback,
  assertCanSettle,
  assertNextVersion,
  assertSamePlayer,
  currentVersionOf,
  type TransitionInput,
  versionPosition,
} from './entities/bet-transitions';
import { LedgerEntryType } from './enums/ledger-entry-type.enum';
import { PlayerScoresRepository } from './player-scores.repository';
import { PlayersRepository } from './players.repository';
import { ScoreLedgerRepository } from './score-ledger.repository';

export interface SettleBetCommand {
  eventId: string;
  betVersion: number;
  betId: string;
  playerId: string;
  currency: string;
  stake: string;
  /** Чистый выигрыш (net winnings): stake из него не вычитается (§5.1). */
  winAmount: string;
  settledAt: string;
}

export interface RollbackBetCommand {
  eventId: string;
  betVersion: number;
  betId: string;
  playerId: string;
}

export interface SettlementResult {
  betId: string;
  playerId: string;
  exchangeRateUsd: string;
  rateConfigVersion: string;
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
 *
 * betVersion проверяется под блокировкой строки ставки (§27.5): применяется только версия
 * current + 1. Любая ошибка откатывает всю транзакцию вместе со строкой inbox.
 */
@Injectable()
export class BetsService {
  constructor(
    private readonly bets: BetsRepository,
    private readonly ledger: ScoreLedgerRepository,
    private readonly playerScores: PlayerScoresRepository,
    private readonly players: PlayersRepository,
    private readonly rates: CurrencyRateSnapshotService,
    private readonly scoring: ScoringService,
  ) {}

  /** Шаги 2–8 алгоритма settlement (§9.1, §21.3). */
  async settle(tx: TransactionClient, command: SettleBetCommand): Promise<SettlementResult> {
    // До создания строки ставки: FK на users отклонил бы неизвестного игрока ошибкой БД.
    await this.assertPlayer(tx, command.playerId);

    // FOR UPDATE не блокирует отсутствующую строку: сначала создаём её, затем блокируем.
    await this.bets.insertPending(tx, {
      betId: command.betId,
      playerId: command.playerId,
      currency: command.currency,
      stake: command.stake,
      winAmount: command.winAmount,
      betVersion: command.betVersion,
    });

    const bet = await this.bets.findByIdForUpdate(tx, command.betId);
    if (!bet) {
      throw new Error(`Bet ${command.betId} must exist after INSERT ... ON CONFLICT`);
    }
    assertSamePlayer(bet, command);
    await this.assertNextVersion(tx, bet, command.betId, command);
    assertCanSettle(bet);

    // Курс — из неизменяемого snapshot, действовавшего на settledAt, а не на момент
    // обработки (§28.3). Нет snapshot — постоянная ошибка без fallback-курса.
    const rate = await this.rates.findRate(tx, command.currency, new Date(command.settledAt));
    const score = this.scoring.calculate(command.winAmount, rate.rateToUsd);
    const exchangeRateUsd = rate.rateToUsd.toFixed();

    await this.bets.markSettled(tx, {
      betId: command.betId,
      betVersion: command.betVersion,
      exchangeRateUsd,
      rateConfigVersion: rate.rateConfigVersion,
      scoreAwarded: score,
      settledAt: command.settledAt,
    });
    await this.ledger.insert(tx, {
      playerId: command.playerId,
      betId: command.betId,
      eventId: command.eventId,
      type: LedgerEntryType.CREDIT,
      amount: score,
    });
    await this.playerScores.credit(tx, command.playerId, score);

    return {
      betId: command.betId,
      playerId: command.playerId,
      exchangeRateUsd,
      rateConfigVersion: rate.rateConfigVersion,
      scoreAwarded: score,
    };
  }

  /**
   * Шаги 2–7 алгоритма rollback (§9.2, §21.4). Списывается сохранённое score_awarded — без
   * пересчёта по текущему курсу (§3.2, §7.4).
   */
  async rollback(tx: TransactionClient, command: RollbackBetCommand): Promise<RollbackResult> {
    await this.assertPlayer(tx, command.playerId);

    const bet = await this.bets.findByIdForUpdate(tx, command.betId);
    if (!bet) {
      // Settlement ещё не применён: событие не теряется, а уходит на ограниченный retry (§9.4).
      throw new BetNotFoundError(command.betId);
    }
    assertSamePlayer(bet, command);
    await this.assertNextVersion(tx, bet, command.betId, command);
    assertCanRollback(bet);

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
    await this.bets.markRolledBack(tx, bet.betId, command.betVersion);

    return { betId: bet.betId, playerId: bet.playerId, scoreDebited: amount };
  }

  /** playerId — зарегистрированный PLAYER (§26.2); пользователь автоматически не создаётся. */
  private async assertPlayer(tx: TransactionClient, playerId: string): Promise<void> {
    if (!(await this.players.isPlayer(tx, playerId))) {
      throw new PlayerNotFoundError(playerId);
    }
  }

  /**
   * Строгая последовательность: применяется только current + 1 (§27.5). Для конфликта
   * версий в диагностику попадает eventId события, которое уже применило эту версию.
   */
  private async assertNextVersion(
    tx: TransactionClient,
    bet: BetEntity,
    betId: string,
    event: TransitionInput,
  ): Promise<void> {
    const appliedEventId =
      versionPosition(currentVersionOf(bet), event.betVersion) === 'same'
        ? await this.bets.findEventIdOfVersion(tx, betId, event.betVersion, event.eventId)
        : null;
    assertNextVersion(bet, betId, event, appliedEventId);
  }
}
