import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';

import { AuditModule } from '../audit/audit.module';
import { RateLimitModule } from '../auth/rate-limit';
import { EventsPublisherModule } from '../events/events-publisher.module';
import { UsersModule } from '../users/users.module';
import { DevToolsGateMiddleware } from './dev-tools-gate.middleware';
import { DevToolsController } from './dev-tools.controller';
import { DevToolsRepository } from './dev-tools.repository';
import { DevToolsService } from './dev-tools.service';

/**
 * Developer Console API (§24.4). Публикует только через EventsPublisherModule (BetEventProducer);
 * ScoringModule и BetsModule не подключаются: у роли API нет прав записи в их таблицы.
 */
@Module({
  imports: [EventsPublisherModule, AuditModule, UsersModule, RateLimitModule],
  controllers: [DevToolsController],
  providers: [DevToolsService, DevToolsRepository],
})
export class DevToolsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(DevToolsGateMiddleware).forRoutes(DevToolsController);
  }
}
