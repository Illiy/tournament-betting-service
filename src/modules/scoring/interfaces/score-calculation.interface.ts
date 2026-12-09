/** Результат расчёта очков за settlement (§7). Все значения — десятичные строки. */
export interface ScoreCalculation {
  currency: string;
  winAmount: string;
  /** Курс USD за 1 единицу валюты, применённый при расчёте. */
  exchangeRateUsd: string;
  /** Сумма выигрыша в USD до округления. */
  winAmountUsd: string;
  /** Начисленные очки: округление ROUND_HALF_UP до 6 знаков. */
  score: string;
}
