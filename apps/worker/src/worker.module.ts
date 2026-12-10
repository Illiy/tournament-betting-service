import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';

import { AllExceptionsFilter } from '../../api/src/common/filters/all-exceptions.filter';
import { configModuleOptions } from '../../api/src/config/configuration';
import { HealthModule } from '../../api/src/health/health.module';
import { DatabaseModule } from '../../api/src/infrastructure/database/database.module';
import { LoggerModule } from '../../api/src/infrastructure/logger/logger.module';
import { MetricsModule } from '../../api/src/infrastructure/metrics/metrics.module';
import { RabbitMQModule } from '../../api/src/infrastructure/rabbitmq/rabbitmq.module';
import { EventsConsumerModule } from '../../api/src/modules/events/events-consumer.module';

/**
 * Worker-процесс (§4.1): RabbitMQ consumers, retry/DLQ и обработка бизнес-событий.
 * Та же backend-кодовая база, что у API, но другой runtime-процесс: своя конфигурация
 * (без секретов API, §33.2), свои пулы PostgreSQL и соединение RabbitMQ, свой /metrics
 * (WORKER_METRICS_PORT) и health checks (WORKER_PORT). REST API Worker не обслуживает.
 */
@Module({
  imports: [
    ConfigModule.forRoot(configModuleOptions('worker')),
    LoggerModule.forRoot(),
    MetricsModule.forWorker(),
    DatabaseModule,
    // Worker — единственный процесс, который объявляет топологию RabbitMQ (§31.4).
    RabbitMQModule.forWorker(),
    EventsConsumerModule,
    HealthModule.forWorker(),
  ],
  providers: [{ provide: APP_FILTER, useClass: AllExceptionsFilter }],
})
export class WorkerModule {}
