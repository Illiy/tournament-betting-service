import { Module } from '@nestjs/common';

import { CurrencyConverterService } from './currency-converter.service';
import { ScoringService } from './scoring.service';

@Module({
  providers: [CurrencyConverterService, ScoringService],
  exports: [CurrencyConverterService, ScoringService],
})
export class ScoringModule {}
