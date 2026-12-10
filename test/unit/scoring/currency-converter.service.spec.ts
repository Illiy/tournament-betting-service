import { loadAppConfig } from '../../../apps/api/src/config/configuration';
import { CurrencyConverterService } from '../../../apps/api/src/modules/scoring/currency-converter.service';
import { UNIT_ENV } from '../../support/unit';

const workerConfig = (overrides: Record<string, string> = {}) =>
  loadAppConfig({ ...UNIT_ENV, ...overrides }, 'worker');

/**
 * §7.2: список валют конфигурации для проверки события. Курсов сервис не выдаёт — курс
 * выбирается по settledAt из snapshots в БД (§28.3).
 */
describe('CurrencyConverterService', () => {
  const converter = new CurrencyConverterService(workerConfig());

  it('lists the configured currencies', () => {
    expect(converter.supportedCurrencies()).toEqual(['USD', 'EUR', 'THB', 'BTC']);
  });

  it('knows only configured codes, case-sensitively, without a default currency', () => {
    expect(converter.isSupported('EUR')).toBe(true);
    expect(converter.isSupported('eur')).toBe(false);
    expect(converter.isSupported('GBP')).toBe(false);
    expect(converter.isSupported('')).toBe(false);
  });

  it('does not expose configured rates: rates come from snapshots by settledAt', () => {
    expect('getRate' in converter).toBe(false);
    expect('toUsd' in converter).toBe(false);
  });

  it('uses the currencies of its own configuration', () => {
    const other = new CurrencyConverterService(
      workerConfig({ CURRENCY_RATES_USD: 'USD:1,EUR:2', CURRENCY_SCALES: 'USD:2,EUR:2' }),
    );
    expect(other.supportedCurrencies()).toEqual(['USD', 'EUR']);
    expect(other.isSupported('THB')).toBe(false);
  });
});
