import type { BetStatus } from '../enums/bet-status.enum';

/** Строка таблицы bets. Денежные значения — десятичные строки (§2.4). */
export interface BetEntity {
  betId: string;
  playerId: string;
  currency: string;
  stake: string;
  winAmount: string;
  exchangeRateUsd: string | null;
  /** Версия snapshot курсов, по которой рассчитана ставка (§28.3). */
  rateConfigVersion: string | null;
  scoreAwarded: string | null;
  status: BetStatus;
  /** betVersion последнего применённого события ставки (§27.1, §27.5). */
  betVersion: number;
  settledAt: Date | null;
}
