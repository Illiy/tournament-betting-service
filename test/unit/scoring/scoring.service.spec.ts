import { ErrorCode } from '../../../src/common/exceptions/error-codes';
import { CurrencyConverterService } from '../../../src/modules/scoring/currency-converter.service';
import { ScoringService } from '../../../src/modules/scoring/scoring.service';
import { unitConfig } from '../../support/unit';
import { thrownBy } from '../../support/errors';

/** §7, §12.1: расчёт очков, конвертация валют, округление, неизвестные валюты. */
describe('ScoringService', () => {
  const scoring = new ScoringService(new CurrencyConverterService(unitConfig()));

  describe('1 point per 1 USD of the win amount', () => {
    it.each([
      ['USD', '120.50', '1', '120.500000'],
      ['EUR', '100', '1.08', '108.000000'],
      ['EUR', '100.00', '1.08', '108.000000'],
      ['THB', '1000', '0.031', '31.000000'],
      ['BTC', '0.00012345', '95000', '11.727750'],
    ])('%s %s at rate %s gives %s points', (currency, winAmount, rate, score) => {
      expect(scoring.calculate(currency, winAmount)).toEqual({
        currency,
        winAmount,
        exchangeRateUsd: rate,
        winAmountUsd: expect.any(String),
        score,
      });
    });

    it('gives zero points for a zero win', () => {
      expect(scoring.calculate('EUR', '0').score).toBe('0.000000');
      expect(scoring.calculate('USD', '0.00').score).toBe('0.000000');
    });

    it('keeps the unrounded USD amount for the record', () => {
      expect(scoring.calculate('EUR', '0.12345678')).toMatchObject({
        winAmountUsd: '0.1333333224',
        score: '0.133333',
      });
    });
  });

  describe('rounding (§7.3)', () => {
    it.each([
      ['0.00000050', '0.000001'], // ровно половина — вверх
      ['0.00000049', '0.000000'],
      ['0.00000250', '0.000003'], // ROUND_HALF_UP, а не банковское округление (было бы 0.000002)
      ['0.00000349', '0.000003'],
      ['12.34567850', '12.345679'],
    ])('rounds %s USD half up to %s', (winAmount, score) => {
      expect(scoring.calculate('USD', winAmount).score).toBe(score);
    });

    it('rounds once, after exact decimal multiplication', () => {
      // 0.0001125 × 1.08 = 0.0001215 ровно; в числах с плавающей точкой получилось бы 0.000121.
      expect(Number(0.0001125 * 1.08).toFixed(6)).toBe('0.000121');
      expect(scoring.calculate('EUR', '0.00011250')).toMatchObject({
        winAmountUsd: '0.0001215',
        score: '0.000122',
      });
    });

    it('does not lose precision on the largest amounts', () => {
      expect(scoring.calculate('USD', '999999999999.99999999').score).toBe('1000000000000.000000');
      expect(scoring.calculate('THB', '999999999999.99999999')).toMatchObject({
        winAmountUsd: '30999999999.99999999969',
        score: '31000000000.000000',
      });
    });
  });

  describe('unsupported currency', () => {
    it.each(['GBP', 'usd', 'XXX', ''])('rejects %j without a default rate', (currency) => {
      expect(thrownBy(() => scoring.calculate(currency, '10.00'))).toMatchObject({
        code: ErrorCode.UNSUPPORTED_CURRENCY,
        category: 'permanent',
      });
    });
  });

  describe('NUMERIC(20,6) range', () => {
    it('accepts the largest score that fits', () => {
      // 1052631578.94736842 × 95000 = 99 999 999 999 999.9999
      expect(scoring.calculate('BTC', '1052631578.94736842').score).toBe('99999999999999.999900');
    });

    it('rejects a score that does not fit as a permanent error', () => {
      expect(thrownBy(() => scoring.calculate('BTC', '1052631578.94736843'))).toMatchObject({
        code: ErrorCode.SCORE_OUT_OF_RANGE,
        category: 'permanent',
      });
    });
  });
});
