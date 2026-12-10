import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { appConfig } from '../../config/configuration';

/**
 * Валюты текущей конфигурации (§7.2, §25.5) — для проверки события до транзакции:
 * неизвестная валюта не трактуется как USD и не получает курс по умолчанию.
 *
 * Курсы отсюда не берутся: курс ставки выбирается по settledAt из неизменяемых snapshots
 * в БД (CurrencyRateSnapshotService.findRate, §28.3), а не из конфигурации Worker в момент
 * обработки.
 */
@Injectable()
export class CurrencyConverterService {
  private readonly currencies: readonly string[];

  constructor(@Inject(appConfig.KEY) config: ConfigType<typeof appConfig>) {
    this.currencies = [...config.currencyRates.keys()];
  }

  isSupported(currency: string): boolean {
    return this.currencies.includes(currency);
  }

  supportedCurrencies(): string[] {
    return [...this.currencies];
  }
}
