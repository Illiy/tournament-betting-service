import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';

import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { HttpInFlightInterceptor } from './common/interceptors/http-in-flight.interceptor';
import { configModuleOptions } from './config/configuration';
import { HealthModule } from './health/health.module';
import { DatabaseModule } from './infrastructure/database/database.module';
import { LoggerModule } from './infrastructure/logger/logger.module';
import { MetricsModule } from './infrastructure/metrics/metrics.module';
import { RabbitMQModule } from './infrastructure/rabbitmq/rabbitmq.module';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { DevToolsModule } from './modules/dev-tools/dev-tools.module';
import { EventsPublisherModule } from './modules/events/events-publisher.module';
import { LeaderboardModule } from './modules/leaderboard/leaderboard.module';
import { UsersModule } from './modules/users/users.module';

/**
 * API-процесс (§4.1): REST API, auth, users, leaderboard, health и административные endpoints.
 * RabbitMQ-сообщения не потребляет — это делает Worker (apps/worker).
 *
 * Безопасность по умолчанию (§23.10): каждый маршрут требует access JWT (JwtAuthGuard), кроме
 * @Public() и health; затем RolesGuard проверяет @Roles(). Порядок guards — порядок провайдеров.
 */
@Module({
  imports: [
    ConfigModule.forRoot(configModuleOptions()),
    LoggerModule.forRoot(),
    MetricsModule,
    DatabaseModule,
    // Только публикация и пассивная проверка топологии: её объявляет Worker (§31.4).
    RabbitMQModule.forApi(),
    EventsPublisherModule,
    AuditModule,
    UsersModule,
    AuthModule,
    LeaderboardModule,
    DevToolsModule,
    HealthModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_INTERCEPTOR, useClass: HttpInFlightInterceptor },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
})
export class AppModule {}
