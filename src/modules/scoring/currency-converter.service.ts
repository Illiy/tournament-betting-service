import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { appConfig } from '../../config/configuration';
import type { CurrencyRates } from '../../config/currency-rates.config';
import { UnsupportedCurrencyError } from '../../common/exceptions/event-processing.exceptions';
import { PreciseDecimal } from '../../common/utils/decimal.util';

/**
 * Конвертация в USD по курсам из конфигурации (§7.2).
 * Неизвестная валюта не трактуется как USD и не получает курс по умолчанию.
 */
@Injectable()
export class CurrencyConverterService {
  private readonly rates: CurrencyRates;

  constructor(@Inject(appConfig.KEY) config: ConfigType<typeof appConfig>) {
    this.rates = config.currencyRates;
  }

  isSupported(currency: string): boolean {
    return this.rates.has(currency);
  }

  supportedCurrencies(): string[] {
    return [...this.rates.keys()];
  }

  /** Сколько USD стоит одна единица валюты. */
  getRate(currency: string): PreciseDecimal {
    const rate = this.rates.get(currency);
    if (!rate) {
      throw new UnsupportedCurrencyError(currency);
    }
    return new PreciseDecimal(rate);
  }

  /** Точная сумма в USD, без округления: округляет только ScoringService (§7.3). */
  toUsd(amount: string, currency: string): PreciseDecimal {
    return new PreciseDecimal(amount).times(this.getRate(currency));
  }
}
