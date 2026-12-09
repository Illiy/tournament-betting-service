import { ErrorCode } from '../../../src/common/exceptions/error-codes';
import { CurrencyConverterService } from '../../../src/modules/scoring/currency-converter.service';
import { unitConfig } from '../../support/unit';
import { thrownBy } from '../../support/errors';

/** §7.2: курсы только из конфигурации, без курса по умолчанию. */
describe('CurrencyConverterService', () => {
  const converter = new CurrencyConverterService(unitConfig());

  it('lists the configured currencies', () => {
    expect(converter.supportedCurrencies()).toEqual(['USD', 'EUR', 'THB', 'BTC']);
  });

  it('knows only configured codes, case-sensitively', () => {
    expect(converter.isSupported('EUR')).toBe(true);
    expect(converter.isSupported('eur')).toBe(false);
    expect(converter.isSupported('GBP')).toBe(false);
  });

  it('returns the configured rate as a decimal', () => {
    expect(converter.getRate('THB').toFixed()).toBe('0.031');
    expect(converter.getRate('USD').toFixed()).toBe('1');
  });

  it('converts exactly, without rounding', () => {
    expect(converter.toUsd('0.1', 'THB').toFixed()).toBe('0.0031');
    expect(converter.toUsd('0.29', 'EUR').toFixed()).toBe('0.3132');
  });

  it('rejects an unknown currency instead of treating it as USD', () => {
    expect(thrownBy(() => converter.getRate('JPY'))).toMatchObject({
      code: ErrorCode.UNSUPPORTED_CURRENCY,
      details: { currency: 'JPY' },
    });
    expect(() => converter.toUsd('1', 'JPY')).toThrow(/not supported/);
  });

  it('uses the rates of its own configuration', () => {
    const other = new CurrencyConverterService(unitConfig({ CURRENCY_RATES_USD: 'USD:1,EUR:2' }));
    expect(other.getRate('EUR').toFixed()).toBe('2');
    expect(other.isSupported('THB')).toBe(false);
  });
});
