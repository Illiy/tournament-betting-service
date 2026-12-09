import { Module } from '@nestjs/common';

import { BetsModule } from '../bets/bets.module';
import { ScoringModule } from '../scoring/scoring.module';
import { BetRollbackConsumer } from './consumers/bet-rollback.consumer';
import { BetSettledConsumer } from './consumers/bet-settled.consumer';
import { BetRollbackHandler } from './handlers/bet-rollback.handler';
import { BetSettledHandler } from './handlers/bet-settled.handler';
import { ProcessedEventsRepository } from './processed-events.repository';
import { BetEventProducer } from './producers/bet-event.producer';

@Module({
  imports: [BetsModule, ScoringModule],
  providers: [
    ProcessedEventsRepository,
    BetSettledHandler,
    BetRollbackHandler,
    BetSettledConsumer,
    BetRollbackConsumer,
    BetEventProducer,
  ],
  exports: [BetEventProducer],
})
export class EventsModule {}
