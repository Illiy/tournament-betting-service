import { createHash } from 'node:crypto';

import type { CurrencyRates } from '../../config/currency-rates.config';

/**
 * Каноническая запись набора курсов (§28.2): валюты по возрастанию кода, курс без лишних
 * нулей и экспоненты, затем момент начала действия в UTC.
 *
 * `BTC:95000,EUR:1.08,THB:0.031,USD:1@2026-01-01T00:00:00.000Z`
 *
 * Порядок валют в CURRENCY_RATES_USD и запись курса (`1.080`, `01.08`) на неё не влияют:
 * одинаковые по смыслу конфигурации двух Worker дают одну и ту же версию.
 */
export function canonicalRateConfig(rates: CurrencyRates, effectiveFrom: Date): string {
  const entries = [...rates.entries()]
    // Коды — три латинские буквы: сравнение по code point, без зависимости от локали.
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([code, rate]) => `${code}:${rate.toFixed()}`);
  return `${entries.join(',')}@${effectiveFrom.toISOString()}`;
}

/**
 * Версия snapshot курсов: sha256 канонической записи — 64 hex-символа,
 * помещается в `rate_config_version VARCHAR(64)` (§6.6). Секретов в записи нет.
 */
export function rateConfigVersion(rates: CurrencyRates, effectiveFrom: Date): string {
  return createHash('sha256')
    .update(canonicalRateConfig(rates, effectiveFrom), 'utf8')
    .digest('hex');
}
