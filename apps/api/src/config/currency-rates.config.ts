import Decimal from 'decimal.js';

/** Курс: сколько USD стоит одна единица валюты (§7.1). */
export type CurrencyRates = ReadonlyMap<string, Decimal>;

export class CurrencyRatesConfigError extends Error {
  constructor(message: string) {
    super(`CURRENCY_RATES_USD: ${message}`);
    this.name = 'CurrencyRatesConfigError';
  }
}

const CURRENCY_CODE = /^[A-Z]{3}$/;
const DECIMAL_STRING = /^\d+(\.\d+)?$/;

// Курс хранится в bets.exchange_rate_usd типа NUMERIC(20,10).
const MAX_RATE_INTEGER_DIGITS = 10;
const MAX_RATE_FRACTION_DIGITS = 10;

/**
 * Разбирает и проверяет строку вида `USD:1,EUR:1.08,THB:0.031,BTC:95000`.
 *
 * Правила §7.2: курс каждой валюты — положительное десятичное число,
 * курс USD обязан быть равен 1, неизвестная валюта не получает курс по умолчанию.
 */
export function parseCurrencyRates(raw: string): CurrencyRates {
  if (raw.trim() === '') {
    throw new CurrencyRatesConfigError('value is empty');
  }

  const rates = new Map<string, Decimal>();

  for (const part of raw.split(',')) {
    const entry = part.trim();
    const separator = entry.indexOf(':');
    if (separator <= 0 || separator !== entry.lastIndexOf(':')) {
      throw new CurrencyRatesConfigError(`invalid entry "${entry}", expected CODE:RATE`);
    }

    const code = entry.slice(0, separator).trim();
    const value = entry.slice(separator + 1).trim();

    if (!CURRENCY_CODE.test(code)) {
      throw new CurrencyRatesConfigError(
        `invalid currency code "${code}", expected 3 uppercase letters`,
      );
    }
    if (rates.has(code)) {
      throw new CurrencyRatesConfigError(`currency "${code}" is listed more than once`);
    }
    if (!DECIMAL_STRING.test(value)) {
      throw new CurrencyRatesConfigError(
        `rate of ${code} must be a decimal number, got "${value}"`,
      );
    }

    const rate = new Decimal(value);
    if (rate.lte(0)) {
      throw new CurrencyRatesConfigError(`rate of ${code} must be positive`);
    }

    const [integerPart = '', fractionPart = ''] = rate.toFixed().split('.');
    if (
      integerPart.length > MAX_RATE_INTEGER_DIGITS ||
      fractionPart.length > MAX_RATE_FRACTION_DIGITS
    ) {
      throw new CurrencyRatesConfigError(
        `rate of ${code} does not fit NUMERIC(20,10): at most ${MAX_RATE_INTEGER_DIGITS} integer and ${MAX_RATE_FRACTION_DIGITS} fraction digits`,
      );
    }

    rates.set(code, rate);
  }

  const usd = rates.get('USD');
  if (!usd) {
    throw new CurrencyRatesConfigError('rate of USD is required');
  }
  if (!usd.eq(1)) {
    throw new CurrencyRatesConfigError('rate of USD must be equal to 1');
  }

  return rates;
}

/** Допустимое число дробных знаков входной суммы по валюте (§25.5). */
export type CurrencyScales = ReadonlyMap<string, number>;

// Колонки сумм — NUMERIC(20,8): валюта не может разрешать больше 8 дробных знаков.
const MAX_AMOUNT_SCALE = 8;

/**
 * Разбирает `USD:2,EUR:2,THB:2,BTC:8` (CURRENCY_SCALES) и сверяет набор валют с курсами:
 * у каждой валюты с курсом должна быть явная scale, лишних валют быть не должно.
 */
export function parseCurrencyScales(raw: string, rates: CurrencyRates): CurrencyScales {
  const scales = new Map<string, number>();
  for (const part of raw.split(',')) {
    const entry = part.trim();
    const match = /^([A-Z]{3}):(\d)$/.exec(entry);
    if (!match) {
      throw new Error(`CURRENCY_SCALES: invalid entry "${entry}", expected CODE:SCALE (0-8)`);
    }
    const [, code = '', digits = ''] = match;
    const scale = Number.parseInt(digits, 10);
    if (scale > MAX_AMOUNT_SCALE) {
      throw new Error(`CURRENCY_SCALES: scale of ${code} must be at most ${MAX_AMOUNT_SCALE}`);
    }
    if (scales.has(code)) {
      throw new Error(`CURRENCY_SCALES: currency "${code}" is listed more than once`);
    }
    scales.set(code, scale);
  }
  for (const code of rates.keys()) {
    if (!scales.has(code)) {
      throw new Error(`CURRENCY_SCALES: scale of ${code} is required (it has a rate)`);
    }
  }
  for (const code of scales.keys()) {
    if (!rates.has(code)) {
      throw new Error(`CURRENCY_SCALES: ${code} has no rate in CURRENCY_RATES_USD`);
    }
  }
  return scales;
}
