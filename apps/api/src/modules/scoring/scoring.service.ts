import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import { ScoreOutOfRangeError } from '../../common/exceptions/event-processing.exceptions';
import { PreciseDecimal, SCORE_LIMIT, SCORE_SCALE } from '../../common/utils/decimal.util';

/** Неотрицательная десятичная строка: без знака, экспоненты, пробелов, NaN и Infinity. */
const NON_NEGATIVE_DECIMAL = /^\d+(\.\d+)?$/;

/**
 * Расчёт очков: 1 очко за каждый 1 USD чистого выигрыша (§7.1, §28.1).
 *
 * `score = winAmount × rateToUsd`. winAmount — чистый выигрыш (net): возвращённая ставка
 * в него не входит, stake повторно не вычитается (§27.3). Курс приходит из snapshot,
 * действовавшего на settledAt (CurrencyRateSnapshotService.findRate, §28.3), — сервис
 * конфигурацию курсов не читает. Умножение точное (decimal.js, 64 значащие цифры),
 * округление ROUND_HALF_UP до 6 знаков — единственная точка округления очков (§7.3, §25.7).
 */
@Injectable()
export class ScoringService {
  static readonly ROUNDING = PreciseDecimal.ROUND_HALF_UP;

  /**
   * Очки за settlement — десятичная строка ровно с 6 дробными знаками (NUMERIC(20,6)).
   * Очки, не помещающиеся в NUMERIC(20,6), — ScoreOutOfRangeError (permanent).
   */
  calculate(winAmount: Decimal | string, rateToUsd: Decimal): string {
    const amount = toNonNegativeDecimal(winAmount);
    const rate = toPositiveRate(rateToUsd);

    const score = amount.times(rate).toDecimalPlaces(SCORE_SCALE, ScoringService.ROUNDING);
    if (score.gte(SCORE_LIMIT)) {
      throw new ScoreOutOfRangeError(score.toFixed(SCORE_SCALE));
    }
    return score.toFixed(SCORE_SCALE);
  }
}

/**
 * Decimal с точностью 64 цифры из строки или Decimal. JS number не принимается (§25.2):
 * его двоичное значение уже могло потерять десятичную точность.
 */
function toNonNegativeDecimal(value: Decimal | string): PreciseDecimal {
  if (typeof value === 'string') {
    if (!NON_NEGATIVE_DECIMAL.test(value)) {
      throw new RangeError('winAmount must be a non-negative decimal string');
    }
    return new PreciseDecimal(value);
  }
  if (!Decimal.isDecimal(value)) {
    throw new TypeError('winAmount must be a decimal string or a Decimal, not a JS number');
  }
  if (!value.isFinite() || value.lt(0)) {
    throw new RangeError('winAmount must be a non-negative finite decimal');
  }
  return new PreciseDecimal(value);
}

function toPositiveRate(value: Decimal): PreciseDecimal {
  if (!Decimal.isDecimal(value)) {
    throw new TypeError('rateToUsd must be a Decimal, not a JS number');
  }
  if (!value.isFinite() || value.lte(0)) {
    throw new RangeError('rateToUsd must be a positive finite decimal');
  }
  return new PreciseDecimal(value);
}
