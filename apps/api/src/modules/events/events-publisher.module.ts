import { Module } from '@nestjs/common';

import { DeadLetterRedriveService } from './dead-letter-redrive.service';
import { EventDiagnosticsRepository } from './event-diagnostics.repository';
import { BetEventProducer } from './producers/bet-event.producer';

/**
 * Публикация событий (Producer, §29.2), диагностика публикаций и просмотр/replay DLQ (§29.4).
 * Подключается API-процессом (административные endpoints) и Worker-процессом
 * (через EventsConsumerModule). Consumers сюда не входят: сообщения потребляет только Worker (§4.1).
 *
 * Нужны глобальные DatabaseModule (PrismaService) и RabbitMQModule.
 */
@Module({
  providers: [BetEventProducer, EventDiagnosticsRepository, DeadLetterRedriveService],
  exports: [BetEventProducer, EventDiagnosticsRepository, DeadLetterRedriveService],
})
export class EventsPublisherModule {}
