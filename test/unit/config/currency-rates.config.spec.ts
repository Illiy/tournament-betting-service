import {
  parseCurrencyRates,
  parseCurrencyScales,
} from '../../../apps/api/src/config/currency-rates.config';

/** §7.2: формат CURRENCY_RATES_USD и правила курсов. */
describe('parseCurrencyRates', () => {
  it('parses CODE:RATE pairs into decimals', () => {
    const rates = parseCurrencyRates('USD:1,EUR:1.08,THB:0.031,BTC:95000');

    expect([...rates.entries()].map(([code, rate]) => [code, rate.toFixed()])).toEqual([
      ['USD', '1'],
      ['EUR', '1.08'],
      ['THB', '0.031'],
      ['BTC', '95000'],
    ]);
  });

  it('tolerates spaces around entries and separators', () => {
    const rates = parseCurrencyRates(' USD : 1 , EUR:1.08 ');
    expect(rates.get('EUR')?.toFixed()).toBe('1.08');
  });

  it('accepts USD written as 1.0', () => {
    expect(parseCurrencyRates('USD:1.000').get('USD')?.toFixed()).toBe('1');
  });

  it('keeps precision of rates exactly as written', () => {
    expect(parseCurrencyRates('USD:1,XAU:2650.1234567891').get('XAU')?.toFixed()).toBe(
      '2650.1234567891',
    );
  });

  it.each([
    ['', 'value is empty'],
    ['   ', 'value is empty'],
    ['USD', 'invalid entry "USD", expected CODE:RATE'],
    ['USD:1,EUR', 'invalid entry "EUR", expected CODE:RATE'],
    [':1', 'invalid entry ":1", expected CODE:RATE'],
    ['USD:1:2', 'invalid entry "USD:1:2", expected CODE:RATE'],
    ['USD:1,,EUR:1.08', 'invalid entry "", expected CODE:RATE'],
    ['usd:1', 'invalid currency code "usd", expected 3 uppercase letters'],
    ['USD:1,EURO:1.08', 'invalid currency code "EURO", expected 3 uppercase letters'],
    ['USD:1,EUR:1.08,EUR:1.09', 'currency "EUR" is listed more than once'],
    ['USD:1,EUR:-1.08', 'rate of EUR must be a decimal number, got "-1.08"'],
    ['USD:1,EUR:1e3', 'rate of EUR must be a decimal number, got "1e3"'],
    ['USD:1,EUR:1.', 'rate of EUR must be a decimal number, got "1."'],
    ['USD:1,EUR:abc', 'rate of EUR must be a decimal number, got "abc"'],
    ['USD:1,EUR:', 'rate of EUR must be a decimal number, got ""'],
    ['USD:1,EUR:0', 'rate of EUR must be positive'],
    ['USD:1,EUR:0.000', 'rate of EUR must be positive'],
    ['USD:1,BTC:12345678901', 'rate of BTC does not fit NUMERIC(20,10)'],
    ['USD:1,THB:0.00000000001', 'rate of THB does not fit NUMERIC(20,10)'],
    ['EUR:1.08', 'rate of USD is required'],
    ['USD:2,EUR:1.08', 'rate of USD must be equal to 1'],
  ])('rejects %j: %s', (raw, message) => {
    expect(() => parseCurrencyRates(raw)).toThrow(`CURRENCY_RATES_USD: ${message}`);
  });
});

/** §25.5: допустимое число дробных знаков входной суммы по валюте (CURRENCY_SCALES). */
describe('parseCurrencyScales', () => {
  const rates = parseCurrencyRates('USD:1,EUR:1.08,THB:0.031,BTC:95000');

  it('parses CODE:SCALE pairs for every currency with a rate', () => {
    expect([...parseCurrencyScales('USD:2,EUR:2,THB:2,BTC:8', rates).entries()]).toEqual([
      ['USD', 2],
      ['EUR', 2],
      ['THB', 2],
      ['BTC', 8],
    ]);
  });

  it('tolerates spaces around entries and allows scale 0', () => {
    const scales = parseCurrencyScales(' USD:2 , EUR:0 ', parseCurrencyRates('USD:1,EUR:1.08'));
    expect(scales.get('EUR')).toBe(0);
  });

  it.each([
    ['USD:2,EUR:2,THB:2', 'scale of BTC is required (it has a rate)'],
    ['USD:2,EUR:2,THB:2,BTC:8,GBP:2', 'GBP has no rate in CURRENCY_RATES_USD'],
    ['USD:2,EUR:2,THB:2,BTC:9', 'scale of BTC must be at most 8'],
    ['USD:2,EUR:2,THB:2,BTC:8,USD:2', 'currency "USD" is listed more than once'],
    ['USD:2,EUR:-1,THB:2,BTC:8', 'invalid entry "EUR:-1", expected CODE:SCALE (0-8)'],
    ['USD:2,EUR:10,THB:2,BTC:8', 'invalid entry "EUR:10", expected CODE:SCALE (0-8)'],
    ['usd:2', 'invalid entry "usd:2", expected CODE:SCALE (0-8)'],
    ['', 'invalid entry "", expected CODE:SCALE (0-8)'],
  ])('rejects %j: %s', (raw, message) => {
    expect(() => parseCurrencyScales(raw, rates)).toThrow(`CURRENCY_SCALES: ${message}`);
  });
});
