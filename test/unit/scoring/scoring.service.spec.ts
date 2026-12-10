import Decimal from 'decimal.js';

import { ErrorCode } from '../../../apps/api/src/common/exceptions/error-codes';
import { PreciseDecimal } from '../../../apps/api/src/common/utils/decimal.util';
import { ScoringService } from '../../../apps/api/src/modules/scoring/scoring.service';
import { thrownBy } from '../../support/errors';

const rate = (value: string): Decimal => new Decimal(value);

/**
 * §7, §25.9, §28.1: score = winAmount × rateToUsd; winAmount — чистый выигрыш (net),
 * курс приходит из snapshot, округление ROUND_HALF_UP до 6 знаков в одной точке.
 */
describe('ScoringService', () => {
  const scoring = new ScoringService();

  describe('1 point per 1 USD of the net win', () => {
    it.each([
      ['USD', '120.50', '1', '120.500000'],
      ['EUR', '100', '1.08', '108.000000'],
      ['EUR', '100.00', '1.0800000000', '108.000000'],
      ['THB', '1000.00', '0.031', '31.000000'],
      ['BTC', '0.01', '95000', '950.000000'],
      ['BTC', '0.00012345', '95000', '11.727750'],
    ])('%s %s at rate %s gives %s points', (_currency, winAmount, rateToUsd, score) => {
      expect(scoring.calculate(winAmount, rate(rateToUsd))).toBe(score);
    });

    it('does not subtract the stake: winAmount is already net (§7.1)', () => {
      // stake = 50.00, gross payout = 120.50, winAmount = 70.50: 70.50 × 1.08 = 76.14.
      expect(scoring.calculate('70.50', rate('1.08'))).toBe('76.140000');
    });

    it('gives zero points for a lost bet', () => {
      expect(scoring.calculate('0', rate('1.08'))).toBe('0.000000');
      expect(scoring.calculate('0.00', rate('95000'))).toBe('0.000000');
      expect(scoring.calculate(new Decimal(0), rate('1'))).toBe('0.000000');
    });

    it('accepts the win amount as a Decimal', () => {
      expect(scoring.calculate(new Decimal('70.50'), rate('1.08'))).toBe('76.140000');
      expect(scoring.calculate(new PreciseDecimal('0.01'), new PreciseDecimal('95000'))).toBe(
        '950.000000',
      );
    });

    it('keeps the full precision of an 8-decimal amount times a 10-decimal rate', () => {
      // 12345678.12345678 × 1.2345678901 = 15241577.792729764203139878 ровно.
      expect(scoring.calculate('12345678.12345678', rate('1.2345678901'))).toBe('15241577.792730');
    });
  });

  describe('rounding ROUND_HALF_UP to 6 decimals (§7.3)', () => {
    it.each([
      ['0.00000050', '1', '0.000001'], // ровно половина — вверх
      ['0.00000049', '1', '0.000000'],
      ['0.00000049999999', '1', '0.000000'],
      ['0.00000250', '1', '0.000003'], // банковское округление дало бы 0.000002
      ['0.000001', '0.5', '0.000001'], // 0.0000005 — половина, вверх, а не к чётному
      ['2.5000005', '1', '2.500001'],
      ['12.34567850', '1', '12.345679'],
      ['0.00000001', '0.0000000001', '0.000000'],
    ])('%s × %s rounds to %s', (winAmount, rateToUsd, score) => {
      expect(scoring.calculate(winAmount, rate(rateToUsd))).toBe(score);
    });

    it('rounds once, after exact decimal multiplication', () => {
      // 0.0001125 × 1.08 = 0.0001215 ровно; в числах с плавающей точкой получилось бы 0.000121.
      expect(Number(0.0001125 * 1.08).toFixed(6)).toBe('0.000121');
      expect(scoring.calculate('0.00011250', rate('1.08'))).toBe('0.000122');
    });

    it('does not lose precision on the largest amounts', () => {
      expect(scoring.calculate('999999999999.99999999', rate('1'))).toBe('1000000000000.000000');
      expect(scoring.calculate('999999999999.99999999', rate('0.031'))).toBe('31000000000.000000');
    });
  });

  describe('decimal arithmetic only (§25.2)', () => {
    it('is exact where binary floating point is not', () => {
      expect(0.1 + 0.2).not.toBe(0.3);
      expect(scoring.calculate('0.1', rate('3'))).toBe('0.300000');
      expect(scoring.calculate('0.30000000', rate('1'))).toBe('0.300000');
    });

    it('rejects a JS number instead of a decimal string or Decimal', () => {
      expect(thrownBy(() => scoring.calculate(70.5 as unknown as string, rate('1.08')))).toEqual(
        new TypeError('winAmount must be a decimal string or a Decimal, not a JS number'),
      );
      expect(thrownBy(() => scoring.calculate('70.50', 1.08 as unknown as Decimal))).toEqual(
        new TypeError('rateToUsd must be a Decimal, not a JS number'),
      );
    });

    it.each(['-1.00', '1e3', 'NaN', 'Infinity', '', ' 1', '0x10', '1.'])(
      'rejects the win amount %j',
      (winAmount) => {
        expect(() => scoring.calculate(winAmount, rate('1'))).toThrow(RangeError);
      },
    );

    it.each([new Decimal(-1), new Decimal(NaN), new Decimal(Infinity)])(
      'rejects the Decimal win amount %s',
      (winAmount) => {
        expect(() => scoring.calculate(winAmount, rate('1'))).toThrow(RangeError);
      },
    );

    it.each(['0', '-1.08', 'Infinity', 'NaN'])('rejects the rate %s', (rateToUsd) => {
      expect(() => scoring.calculate('1.00', new Decimal(rateToUsd))).toThrow(
        'rateToUsd must be a positive finite decimal',
      );
    });
  });

  describe('NUMERIC(20,6) range', () => {
    it('accepts the largest score that fits', () => {
      // 1052631578.94736842 × 95000 = 99 999 999 999 999.9999
      expect(scoring.calculate('1052631578.94736842', rate('95000'))).toBe('99999999999999.999900');
    });

    it('rejects a score that does not fit as a permanent error', () => {
      expect(thrownBy(() => scoring.calculate('1052631578.94736843', rate('95000')))).toMatchObject(
        { code: ErrorCode.SCORE_OUT_OF_RANGE, category: 'permanent' },
      );
      expect(
        thrownBy(() => scoring.calculate('999999999999.99999999', rate('9999999999.9999999999'))),
      ).toMatchObject({ code: ErrorCode.SCORE_OUT_OF_RANGE });
    });
  });
});
