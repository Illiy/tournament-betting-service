import { Injectable } from '@nestjs/common';

import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import type { BetEntity } from './entities/bet.entity';
import { BetStatus } from './enums/bet-status.enum';

interface BetRow {
  bet_id: string;
  player_id: string;
  currency: string;
  stake: string;
  win_amount: string;
  exchange_rate_usd: string | null;
  rate_config_version: string | null;
  score_awarded: string | null;
  status: string;
  bet_version: number;
  settled_at: Date | null;
}

export interface NewBet {
  betId: string;
  playerId: string;
  currency: string;
  stake: string;
  winAmount: string;
  betVersion: number;
}

export interface SettledBetUpdate {
  betId: string;
  betVersion: number;
  exchangeRateUsd: string;
  rateConfigVersion: string;
  scoreAwarded: string;
  settledAt: string;
}

/**
 * Доступ к таблице bets. Все методы выполняются в транзакции вызывающего кода.
 * Денежные значения читаются как text, чтобы не терять точность (§2.4).
 */
@Injectable()
export class BetsRepository {
  /**
   * Создаёт ставку в PENDING, если её ещё нет (§21.3). Существующая строка не меняется:
   * уникальность bet_id обеспечивает PRIMARY KEY, а не проверка в коде (§9.3).
   * PENDING живёт только внутри транзакции settlement: для проверки последовательности
   * такая строка означает «ставки ещё нет» (текущая версия 0).
   */
  async insertPending(tx: TransactionClient, bet: NewBet): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO bets (
        bet_id, player_id, currency, stake, win_amount,
        status, bet_version, created_at, updated_at
      )
      VALUES (
        ${bet.betId}::uuid,
        ${bet.playerId}::uuid,
        ${bet.currency},
        ${bet.stake}::numeric,
        ${bet.winAmount}::numeric,
        'PENDING',
        ${bet.betVersion}::integer,
        NOW(),
        NOW()
      )
      ON CONFLICT (bet_id) DO NOTHING
    `;
  }

  /** Читает ставку с блокировкой строки до конца транзакции (SELECT ... FOR UPDATE). */
  async findByIdForUpdate(tx: TransactionClient, betId: string): Promise<BetEntity | null> {
    const rows = await tx.$queryRaw<BetRow[]>`
      SELECT
        bet_id::text AS bet_id,
        player_id::text AS player_id,
        currency,
        stake::text AS stake,
        win_amount::text AS win_amount,
        exchange_rate_usd::text AS exchange_rate_usd,
        rate_config_version,
        score_awarded::text AS score_awarded,
        status::text AS status,
        bet_version,
        settled_at
      FROM bets
      WHERE bet_id = ${betId}::uuid
      FOR UPDATE
    `;
    const row = rows[0];
    return row ? toEntity(row) : null;
  }

  /**
   * eventId события, которое применило данную версию ставки (кроме указанного): диагностика
   * конфликта версий (§27.5). Вызывается под блокировкой строки ставки.
   */
  async findEventIdOfVersion(
    tx: TransactionClient,
    betId: string,
    betVersion: number,
    excludeEventId: string,
  ): Promise<string | null> {
    const rows = await tx.$queryRaw<Array<{ event_id: string }>>`
      SELECT event_id::text AS event_id
      FROM processed_events
      WHERE bet_id = ${betId}::uuid
        AND bet_version = ${betVersion}::integer
        AND event_id <> ${excludeEventId}::uuid
      ORDER BY processed_at
      LIMIT 1
    `;
    return rows[0]?.event_id ?? null;
  }

  /**
   * PENDING → SETTLED с сохранением применённого курса, версии snapshot, начисленных очков
   * и betVersion события (§7.4, §27.5).
   */
  async markSettled(tx: TransactionClient, update: SettledBetUpdate): Promise<void> {
    const updated = await tx.$executeRaw`
      UPDATE bets
      SET
        status = 'SETTLED',
        bet_version = ${update.betVersion}::integer,
        exchange_rate_usd = ${update.exchangeRateUsd}::numeric,
        rate_config_version = ${update.rateConfigVersion},
        score_awarded = ${update.scoreAwarded}::numeric,
        settled_at = ${update.settledAt}::timestamptz,
        updated_at = NOW()
      WHERE bet_id = ${update.betId}::uuid
        AND status = 'PENDING'
    `;
    assertSingleRow(updated, update.betId, BetStatus.PENDING);
  }

  /** SETTLED → ROLLED_BACK; запоминает betVersion события отмены (§27.5). */
  async markRolledBack(tx: TransactionClient, betId: string, betVersion: number): Promise<void> {
    const updated = await tx.$executeRaw`
      UPDATE bets
      SET
        status = 'ROLLED_BACK',
        bet_version = ${betVersion}::integer,
        updated_at = NOW()
      WHERE bet_id = ${betId}::uuid
        AND status = 'SETTLED'
    `;
    assertSingleRow(updated, betId, BetStatus.SETTLED);
  }
}

function toEntity(row: BetRow): BetEntity {
  return {
    betId: row.bet_id,
    playerId: row.player_id,
    currency: row.currency,
    stake: row.stake,
    winAmount: row.win_amount,
    exchangeRateUsd: row.exchange_rate_usd,
    rateConfigVersion: row.rate_config_version,
    scoreAwarded: row.score_awarded,
    status: row.status as BetStatus,
    betVersion: row.bet_version,
    settledAt: row.settled_at,
  };
}

/** Строка заблокирована FOR UPDATE, поэтому иное число строк — ошибка программы. */
function assertSingleRow(updated: number, betId: string, expectedStatus: BetStatus): void {
  if (updated !== 1) {
    throw new Error(
      `Bet ${betId} was expected in status ${expectedStatus}, updated ${updated} rows`,
    );
  }
}
