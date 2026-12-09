import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';

import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { HttpInFlightInterceptor } from './common/interceptors/http-in-flight.interceptor';
import { configModuleOptions } from './config/configuration';
import { HealthModule } from './health/health.module';
import { DatabaseModule } from './infrastructure/database/database.module';
import { LoggerModule } from './infrastructure/logger/logger.module';
import { MetricsModule } from './infrastructure/metrics/metrics.module';
import { RabbitMQModule } from './infrastructure/rabbitmq/rabbitmq.module';
import { BetsModule } from './modules/bets/bets.module';
import { EventsModule } from './modules/events/events.module';
import { LeaderboardModule } from './modules/leaderboard/leaderboard.module';
import { ScoringModule } from './modules/scoring/scoring.module';

@Module({
  imports: [
    ConfigModule.forRoot(configModuleOptions()),
    LoggerModule.forRoot(),
    MetricsModule,
    DatabaseModule,
    RabbitMQModule,
    ScoringModule,
    BetsModule,
    EventsModule,
    LeaderboardModule,
    HealthModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_INTERCEPTOR, useClass: HttpInFlightInterceptor },
  ],
})
export class AppModule {}
