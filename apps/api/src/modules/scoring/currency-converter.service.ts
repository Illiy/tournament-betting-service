import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { appConfig } from '../../config/configuration';

/**
 * Валюты текущей конфигурации процесса (§7.2, §25.5).
 *
 * Ни курс ставки, ни поддержка валюты события отсюда не берутся: и то и другое решает
 * snapshot курсов, действовавший на settledAt (CurrencyRateSnapshotService.findRate, §28.3).
 * Иначе событие, отложенное до смены конфигурации, отклонялось бы по текущему списку валют
 * Worker, хотя курс на его settledAt есть (DEC-070).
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
