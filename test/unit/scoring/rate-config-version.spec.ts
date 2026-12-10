import { createHash } from 'node:crypto';

import { parseCurrencyRates } from '../../../apps/api/src/config/currency-rates.config';
import {
  canonicalRateConfig,
  rateConfigVersion,
} from '../../../apps/api/src/modules/scoring/rate-config-version';

const FROM = new Date('2026-01-01T00:00:00.000Z');

/** §28.2: версия snapshot — hash канонической записи курсов и момента начала действия. */
describe('rate config version', () => {
  it('builds the canonical record: currencies sorted by code, rates normalized, effective time', () => {
    expect(
      canonicalRateConfig(parseCurrencyRates('USD:1,EUR:1.08,THB:0.031,BTC:95000'), FROM),
    ).toBe('BTC:95000,EUR:1.08,THB:0.031,USD:1@2026-01-01T00:00:00.000Z');
  });

  it('is the sha256 hex of the canonical record and fits VARCHAR(64)', () => {
    const version = rateConfigVersion(parseCurrencyRates('USD:1,EUR:1.08'), FROM);
    expect(version).toMatch(/^[0-9a-f]{64}$/);
    expect(version).toBe(
      createHash('sha256').update('EUR:1.08,USD:1@2026-01-01T00:00:00.000Z').digest('hex'),
    );
  });

  it('does not depend on the order of currencies in CURRENCY_RATES_USD', () => {
    expect(rateConfigVersion(parseCurrencyRates('BTC:95000,USD:1,THB:0.031,EUR:1.08'), FROM)).toBe(
      rateConfigVersion(parseCurrencyRates('USD:1,EUR:1.08,THB:0.031,BTC:95000'), FROM),
    );
  });

  it('does not depend on how a rate is written', () => {
    expect(rateConfigVersion(parseCurrencyRates('USD:1.000,EUR:01.0800,BTC:95000.00'), FROM)).toBe(
      rateConfigVersion(parseCurrencyRates('USD:1,EUR:1.08,BTC:95000'), FROM),
    );
  });

  it.each([
    ['a different rate', 'USD:1,EUR:1.09', FROM],
    ['an extra currency', 'USD:1,EUR:1.08,THB:0.031', FROM],
    ['a missing currency', 'USD:1', FROM],
    ['a different effective time', 'USD:1,EUR:1.08', new Date('2026-01-01T00:00:00.001Z')],
  ])('changes with %s', (_, rates, effectiveFrom) => {
    expect(rateConfigVersion(parseCurrencyRates(rates), effectiveFrom)).not.toBe(
      rateConfigVersion(parseCurrencyRates('USD:1,EUR:1.08'), FROM),
    );
  });
});
