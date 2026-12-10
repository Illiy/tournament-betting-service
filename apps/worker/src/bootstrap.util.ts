import type { INestApplication } from '@nestjs/common';
import type { Logger } from 'nestjs-pino';

import { describeError } from '../../api/src/common/utils/sanitize.util';
import type { MetricsService } from '../../api/src/infrastructure/metrics/metrics.service';

/**
 * HTTP-слой Worker-процесса: только GET /health/live и /health/ready, без глобального
 * префикса api и без REST API (§4.1). Вызывается при запуске и в тестах.
 */
export function configureWorkerApp(app: INestApplication): void {
  // Заголовок X-Powered-By сообщал бы клиентам, на чём написан сервис.
  (app.getHttpAdapter().getInstance() as { disable(setting: string): void }).disable(
    'x-powered-by',
  );
}

/**
 * Необработанные ошибки процесса — как в API (apps/api/src/main.ts): rejection только
 * логируется и считается, uncaught exception останавливает процесс через graceful shutdown
 * (consumers перестают брать сообщения, начатая обработка завершается), затем exit(1).
 */
export function installProcessErrorHandlers(
  app: INestApplication,
  logger: Logger,
  metrics: MetricsService,
): void {
  process.on('unhandledRejection', (reason) => {
    metrics.unhandledErrors.inc({ source: 'process' });
    logger.error({ ...describeError(reason) }, 'Unhandled promise rejection', 'Process');
  });
  process.on('uncaughtException', (error) => {
    metrics.unhandledErrors.inc({ source: 'process' });
    logger.fatal({ ...describeError(error) }, 'Uncaught exception, shutting down', 'Process');
    void app.close().finally(() => process.exit(1));
  });
}

/**
 * Ошибка запуска (например, неверная конфигурация): логгер приложения может быть ещё
 * не создан, поэтому одна строка JSON пишется напрямую, без секретов (describeError).
 */
export function reportStartupFailure(error: unknown, message: string): never {
  process.stderr.write(
    `${JSON.stringify({
      level: 'fatal',
      timestamp: new Date().toISOString(),
      message,
      ...describeError(error),
    })}\n`,
  );
  process.exit(1);
}
