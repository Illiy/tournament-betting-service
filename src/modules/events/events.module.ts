import { Module } from '@nestjs/common';

import { BetsModule } from '../bets/bets.module';
import { ScoringModule } from '../scoring/scoring.module';
import { BetRollbackConsumer } from './consumers/bet-rollback.consumer';
import { BetSettledConsumer } from './consumers/bet-settled.consumer';
import { ConsumptionGuard } from './consumption-guard.service';
import { DeadLetterRedriveService } from './dead-letter-redrive.service';
import { BetRollbackHandler } from './handlers/bet-rollback.handler';
import { BetSettledHandler } from './handlers/bet-settled.handler';
import { ProcessedEventsRepository } from './processed-events.repository';
import { BetEventProducer } from './producers/bet-event.producer';

@Module({
  imports: [BetsModule, ScoringModule],
  providers: [
    ProcessedEventsRepository,
    ConsumptionGuard,
    BetSettledHandler,
    BetRollbackHandler,
    BetSettledConsumer,
    BetRollbackConsumer,
    BetEventProducer,
    DeadLetterRedriveService,
  ],
  exports: [BetEventProducer, DeadLetterRedriveService],
})
export class EventsModule {}
