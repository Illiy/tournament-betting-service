import { Module } from '@nestjs/common';

import { ReconciliationService } from './reconciliation.service';

/** Сверка score_ledger ↔ player_scores ↔ bets и пересчёт проекции (§32). */
@Module({
  providers: [ReconciliationService],
  exports: [ReconciliationService],
})
export class ReconciliationModule {}
