import { Module } from '@nestjs/common';

import { ScoringModule } from '../scoring/scoring.module';
import { BetsRepository } from './bets.repository';
import { BetsService } from './bets.service';
import { PlayerScoresRepository } from './player-scores.repository';
import { ScoreLedgerRepository } from './score-ledger.repository';

@Module({
  imports: [ScoringModule],
  providers: [BetsService, BetsRepository, ScoreLedgerRepository, PlayerScoresRepository],
  exports: [BetsService],
})
export class BetsModule {}
