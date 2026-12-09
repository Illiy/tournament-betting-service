import type { BetStatus } from '../enums/bet-status.enum';

/** Строка таблицы bets. Денежные значения — десятичные строки (§2.4). */
export interface BetEntity {
  betId: string;
  playerId: string;
  currency: string;
  stake: string;
  winAmount: string;
  exchangeRateUsd: string | null;
  scoreAwarded: string | null;
  status: BetStatus;
  /** Версия последнего применённого события ставки (§8.5). */
  eventVersion: number;
  settledAt: Date | null;
}
