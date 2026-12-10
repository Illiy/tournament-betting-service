import Decimal from 'decimal.js';

/**
 * Decimal с запасом точности: произведение NUMERIC(20,8) × NUMERIC(20,10)
 * занимает до 40 значащих цифр. Стандартные 20 цифр decimal.js округлили бы
 * промежуточный результат, и итог зависел бы от двойного округления.
 */
export const PreciseDecimal = Decimal.clone({
  precision: 64,
  rounding: Decimal.ROUND_HALF_UP,
  toExpNeg: -64,
  toExpPos: 64,
});

export type PreciseDecimal = InstanceType<typeof PreciseDecimal>;

/** Точность хранения очков (§7.3): NUMERIC(20,6). */
export const SCORE_SCALE = 6;

/** Наибольшее число цифр целой части для NUMERIC(20,6). */
export const SCORE_MAX_INTEGER_DIGITS = 14;

/**
 * Наименьшее значение, которое уже не помещается в NUMERIC(20,6): 10^14.
 * Ограничивает и очки одной ставки, и итоговый счёт игрока.
 */
export const SCORE_LIMIT = new PreciseDecimal(10).pow(SCORE_MAX_INTEGER_DIGITS);

/**
 * Десятичная строка суммы для NUMERIC(20,8): до 12 цифр целой части и до 8 после точки,
 * без знака, экспоненты и ведущих нулей (`050.10` — скорее ошибка источника, чем сумма).
 */
export const MONEY_AMOUNT_PATTERN = /^(0|[1-9]\d{0,11})(\.\d{1,8})?$/;
