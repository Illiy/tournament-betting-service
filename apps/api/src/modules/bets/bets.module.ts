import { Module } from '@nestjs/common';

import { ScoringModule } from '../scoring/scoring.module';
import { BetsRepository } from './bets.repository';
import { BetsService } from './bets.service';
import { PlayerScoresRepository } from './player-scores.repository';
import { PlayersRepository } from './players.repository';
import { ScoreLedgerRepository } from './score-ledger.repository';

@Module({
  imports: [ScoringModule],
  providers: [
    BetsService,
    BetsRepository,
    ScoreLedgerRepository,
    PlayerScoresRepository,
    PlayersRepository,
  ],
  exports: [BetsService],
})
export class BetsModule {}
