import { Module } from '@nestjs/common';

import { BetsModule } from '../bets/bets.module';
import { ScoringModule } from '../scoring/scoring.module';
import { BetEventsConsumer } from './consumers/bet-events.consumer';
import { ConsumptionGuard } from './consumption-guard.service';
import { EventDiagnosticsRetention } from './event-diagnostics-retention.service';
import { EventsPublisherModule } from './events-publisher.module';
import { BetRollbackHandler } from './handlers/bet-rollback.handler';
import { BetSettledHandler } from './handlers/bet-settled.handler';
import { ProcessedEventsRepository } from './processed-events.repository';

/**
 * Обработка событий: единственный consumer `bet.events.queue`, retry/DLQ, бизнес-обработчики
 * и очистка диагностики (§4.1, §29.1). Подключается только Worker-процессом (apps/worker):
 * API сообщения не потребляет.
 *
 * Реэкспортирует EventsPublisherModule: DeadLetterRedriveService, BetEventProducer и
 * EventDiagnosticsRepository доступны модулям, которые импортируют этот.
 */
@Module({
  imports: [BetsModule, ScoringModule, EventsPublisherModule],
  providers: [
    ProcessedEventsRepository,
    ConsumptionGuard,
    BetSettledHandler,
    BetRollbackHandler,
    BetEventsConsumer,
    EventDiagnosticsRetention,
  ],
  exports: [EventsPublisherModule],
})
export class EventsConsumerModule {}
