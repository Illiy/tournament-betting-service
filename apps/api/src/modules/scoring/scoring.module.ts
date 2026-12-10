import { Module } from '@nestjs/common';

import { CurrencyConverterService } from './currency-converter.service';
import { CurrencyRateSnapshotService } from './currency-rate-snapshot.service';
import { CurrencyRateSnapshotsRepository } from './currency-rate-snapshots.repository';
import { ScoringService } from './scoring.service';

/**
 * Расчёт очков и курсы валют (§7, §28). Подключается только Worker-процессом и тестами:
 * при старте CurrencyRateSnapshotService регистрирует snapshot курсов (INSERT, право роли
 * Worker). API-процесс модуль не импортирует.
 */
@Module({
  providers: [
    CurrencyConverterService,
    CurrencyRateSnapshotsRepository,
    CurrencyRateSnapshotService,
    ScoringService,
  ],
  exports: [CurrencyConverterService, CurrencyRateSnapshotService, ScoringService],
})
export class ScoringModule {}
