import { Injectable } from '@nestjs/common';

import { ScoreOutOfRangeError } from '../../common/exceptions/event-processing.exceptions';
import {
  PreciseDecimal,
  SCORE_MAX_INTEGER_DIGITS,
  SCORE_SCALE,
} from '../../common/utils/decimal.util';
import { CurrencyConverterService } from './currency-converter.service';
import type { ScoreCalculation } from './interfaces/score-calculation.interface';

/** Наименьшее значение, которое уже не помещается в NUMERIC(20,6). */
const SCORE_LIMIT = new PreciseDecimal(10).pow(SCORE_MAX_INTEGER_DIGITS);

/**
 * Расчёт очков: 1 очко за каждый 1 USD выигрыша (§7.1).
 *
 * `score = winAmount × exchangeRateToUsd`, decimal arithmetic,
 * округление ROUND_HALF_UP до 6 знаков — только здесь (§7.3).
 */
@Injectable()
export class ScoringService {
  static readonly ROUNDING = PreciseDecimal.ROUND_HALF_UP;

  constructor(private readonly currencyConverter: CurrencyConverterService) {}

  calculate(currency: string, winAmount: string): ScoreCalculation {
    const rate = this.currencyConverter.getRate(currency);
    const winAmountUsd = new PreciseDecimal(winAmount).times(rate);
    const score = winAmountUsd.toDecimalPlaces(SCORE_SCALE, ScoringService.ROUNDING);

    if (score.gte(SCORE_LIMIT)) {
      throw new ScoreOutOfRangeError(score.toFixed(SCORE_SCALE));
    }

    return {
      currency,
      winAmount,
      exchangeRateUsd: rate.toFixed(),
      winAmountUsd: winAmountUsd.toFixed(),
      score: score.toFixed(SCORE_SCALE),
    };
  }
}
