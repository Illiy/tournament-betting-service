import { type INestApplication, RequestMethod, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';

import { AppModule } from './app.module';
import { describeError } from './common/utils/sanitize.util';
import { appConfig, type AppConfig } from './config/configuration';
import { MetricsService } from './infrastructure/metrics/metrics.service';
import { BetRollbackEventDto } from './modules/events/dto/bet-rollback-event.dto';
import { BetSettledEventDto } from './modules/events/dto/bet-settled-event.dto';

export const SWAGGER_PATH = 'api/docs';

/**
 * Настройка HTTP-слоя. Вызывается при запуске и в E2E-тестах, чтобы тесты
 * проверяли то же приложение, что работает в production:
 *
 *   GET /api/v1/leaderboard          — Leaderboard API
 *   GET /health/live, /health/ready  — health checks
 *   GET /api/docs (JSON: /api/docs-json) — Swagger, если SWAGGER_ENABLED
 */
export function configureApp(app: INestApplication): void {
  // Заголовок X-Powered-By сообщал бы клиентам, на чём написан сервис.
  (app.getHttpAdapter().getInstance() as { disable(setting: string): void }).disable(
    'x-powered-by',
  );
  app.setGlobalPrefix('api', {
    exclude: [
      { path: 'health/live', method: RequestMethod.GET },
      { path: 'health/ready', method: RequestMethod.GET },
    ],
  });
  app.enableVersioning({ type: VersioningType.URI });

  if (!app.get<AppConfig>(appConfig.KEY).swaggerEnabled) {
    return;
  }
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Tournament Betting Service')
      .setDescription(
        'Leaderboard API турнира на ставках. Очки начисляются событиями bet.settled ' +
          'и отменяются событиями bet.rollback из RabbitMQ (exchange bet.events). ' +
          'Контракты событий: схемы BetSettledEventDto и BetRollbackEventDto.',
      )
      .setVersion('1.0.0')
      .build(),
    { extraModels: [BetSettledEventDto, BetRollbackEventDto] },
  );
  SwaggerModule.setup(SWAGGER_PATH, app, document);
}

async function bootstrap(): Promise<void> {
  // Ошибку запуска (например, неверную конфигурацию — её проверяет асинхронный
  // ConfigModule.forRoot) Nest по умолчанию печатает своим текстовым логгером и сам
  // завершает процесс. Здесь он её пробрасывает: обработчик ниже пишет одну строку JSON.
  // Буфер логов сбрасывается в Pino явно (flushLogs), после неудачного запуска — отбрасывается.
  const app = await NestFactory.create(AppModule, {
    bufferLogs: true,
    autoFlushLogs: false,
    abortOnError: false,
  });
  // Сигнатура Nest LoggerService: (поля, сообщение, контекст).
  const logger = app.get(Logger);
  app.useLogger(logger);
  app.flushLogs();

  configureApp(app);
  // SIGTERM/SIGINT → graceful shutdown (§13, §22.5): consumers перестают брать сообщения,
  // начатая обработка завершается, затем закрываются RabbitMQ и PostgreSQL.
  app.enableShutdownHooks();

  const metrics = app.get(MetricsService);
  process.on('unhandledRejection', (reason) => {
    metrics.unhandledErrors.inc({ source: 'process' });
    logger.error({ ...describeError(reason) }, 'Unhandled promise rejection', 'Process');
  });
  process.on('uncaughtException', (error) => {
    metrics.unhandledErrors.inc({ source: 'process' });
    logger.fatal({ ...describeError(error) }, 'Uncaught exception, shutting down', 'Process');
    void app.close().finally(() => process.exit(1));
  });

  const config = app.get<AppConfig>(appConfig.KEY);
  await app.listen(config.port);
  logger.log(
    { port: config.port, metricsPort: config.metricsPort },
    'Application started',
    'Bootstrap',
  );
}

if (require.main === module) {
  bootstrap().catch((error: unknown) => {
    // Логгер приложения может быть ещё не создан: пишем JSON напрямую.
    process.stderr.write(
      `${JSON.stringify({
        level: 'fatal',
        timestamp: new Date().toISOString(),
        message: 'Application failed to start',
        ...describeError(error),
      })}\n`,
    );
    process.exit(1);
  });
}
