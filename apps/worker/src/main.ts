import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';

import { type AppConfig, appConfig } from '../../api/src/config/configuration';
import { MetricsService } from '../../api/src/infrastructure/metrics/metrics.service';
import {
  configureWorkerApp,
  installProcessErrorHandlers,
  reportStartupFailure,
} from './bootstrap.util';
import { WorkerModule } from './worker.module';

/**
 * Worker-процесс (§4.1): потребляет bet.events.queue, обрабатывает settlement/rollback,
 * retry и DLQ. HTTP — только health checks на WORKER_PORT (внутренний порт, на хост
 * не публикуется), метрики — на WORKER_METRICS_PORT.
 */
async function bootstrap(): Promise<void> {
  // Как в API: ошибку запуска Nest пробрасывает, а не печатает своим логгером;
  // буфер логов сбрасывается в Pino явно, после неудачного запуска — отбрасывается.
  const app = await NestFactory.create(WorkerModule, {
    bufferLogs: true,
    autoFlushLogs: false,
    abortOnError: false,
  });
  const logger = app.get(Logger);
  app.useLogger(logger);
  app.flushLogs();

  configureWorkerApp(app);
  // SIGTERM/SIGINT → graceful shutdown (§29.5): consumer перестаёт брать сообщения,
  // начатая обработка завершается в пределах SHUTDOWN_TIMEOUT_MS, затем закрываются
  // каналы RabbitMQ и пулы PostgreSQL. Неподтверждённые сообщения брокер доставит повторно.
  app.enableShutdownHooks();
  installProcessErrorHandlers(app, logger, app.get(MetricsService));

  // Namespace 'app' общий: Worker загрузил workerAppConfig под тем же ключом.
  const config = app.get<AppConfig>(appConfig.KEY);
  await app.listen(config.worker.port);
  logger.log(
    { port: config.worker.port, metricsPort: config.worker.metricsPort },
    'Worker started',
    'Bootstrap',
  );
}

if (require.main === module) {
  bootstrap().catch((error: unknown) => reportStartupFailure(error, 'Worker failed to start'));
}
