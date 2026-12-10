import { type INestApplication, RequestMethod, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';

import { AppModule } from './app.module';
import { CSRF_HEADER } from './common/guards/csrf.guard';
import { requireJsonBody } from './common/middleware/require-json-body.middleware';
import { PLAYER_ID_HEADER } from './common/pipes/player-id-header.pipe';
import { createValidationPipe } from './common/pipes/validation.pipe';
import { describeError } from './common/utils/sanitize.util';
import { appConfig, type AppConfig } from './config/configuration';
import { expressTrustProxy } from './config/trust-proxy.config';
import { requestIdMiddleware } from './infrastructure/logger/logger.module';
import { MetricsService } from './infrastructure/metrics/metrics.service';
import { BetRollbackEventDto } from './modules/events/dto/bet-rollback-event.dto';
import { BetSettledEventDto } from './modules/events/dto/bet-settled-event.dto';

export const SWAGGER_PATH = 'api/docs';

/** Preflight кэшируется браузером на 10 минут. */
const CORS_PREFLIGHT_MAX_AGE_SECONDS = 600;

/**
 * CSP API (§23.13): ответы — JSON, своих скриптов, стилей и фреймов нет. upgrade-insecure-requests
 * не ставится: локальный стенд работает по HTTP; HTTPS в production обеспечивает HSTS и прокси.
 */
const API_CSP_DIRECTIVES = {
  'default-src': ["'self'"],
  'base-uri': ["'self'"],
  'connect-src': ["'self'"],
  'font-src': ["'self'"],
  'form-action': ["'self'"],
  'frame-ancestors': ["'none'"],
  'img-src': ["'self'"],
  'object-src': ["'none'"],
  'script-src': ["'self'"],
  'script-src-attr': ["'none'"],
  'style-src': ["'self'"],
};

/**
 * Swagger UI (/api/docs): его HTML содержит inline-стили и data:-картинки (иконки). Скрипты —
 * только собственные файлы swagger-ui, inline-скриптов нет.
 */
const DOCS_CSP_DIRECTIVES = {
  ...API_CSP_DIRECTIVES,
  'img-src': ["'self'", 'data:'],
  'style-src': ["'self'", "'unsafe-inline'"],
};

/** Страница, JSON и статика Swagger UI. Маршрутизация Express не различает регистр — сравнение тоже. */
const isDocsPath = (path: string): boolean => path.toLowerCase().startsWith(`/${SWAGGER_PATH}`);

/** Заголовки безопасности (helmet): строгий CSP для API, ослабленный — только для Swagger UI. */
function securityHeaders(): (request: Request, response: Response, next: NextFunction) => void {
  const api = helmet({
    contentSecurityPolicy: { useDefaults: false, directives: API_CSP_DIRECTIVES },
  });
  const docs = helmet({
    contentSecurityPolicy: { useDefaults: false, directives: DOCS_CSP_DIRECTIVES },
  });
  return (request, response, next) => {
    const middleware = isDocsPath(request.path) ? docs : api;
    middleware(request, response, next);
  };
}

/**
 * Настройка HTTP-слоя. Вызывается при запуске и в E2E-тестах, чтобы тесты
 * проверяли то же приложение, что работает в production:
 *
 *   /api/v1/auth/*                   — регистрация, вход, refresh, выход (§23)
 *   GET /api/v1/leaderboard          — Leaderboard API (access token)
 *   /api/v1/admin/users/*            — блокировка пользователей (ADMIN)
 *   /api/v1/dev-tools/*              — Developer Console API (ADMIN, DEV_TOOLS_ENABLED)
 *   GET /health/live, /health/ready  — health checks
 *   GET /api/docs (JSON: /api/docs-json) — Swagger, если SWAGGER_ENABLED
 *
 * Глобальные guards (JWT, роли) и фильтр ошибок подключает AppModule; здесь — то, что живёт
 * на уровне HTTP-сервера: заголовки безопасности, CORS, cookie, лимит тела, валидация.
 */
export function configureApp(app: INestApplication): void {
  const config = app.get<AppConfig>(appConfig.KEY);
  const expressApp = app as NestExpressApplication;

  // Заголовок X-Powered-By сообщал бы клиентам, на чём написан сервис.
  expressApp.disable('x-powered-by');
  // IP клиента за обратным прокси (TRUST_PROXY, §23.11): от req.ip зависят rate limit и IP
  // сессий. По умолчанию false: X-Forwarded-For не читается, иначе клиент подставил бы любой адрес.
  expressApp.set('trust proxy', expressTrustProxy(config.http.trustProxy));
  // Первым: requestId есть и у ответов, отклонённых до маршрута (§26.5).
  app.use(requestIdMiddleware());
  app.use(securityHeaders());
  app.use(cookieParser());
  // Только allowlist origins, с cookie (credentials); '*' с credentials браузеры не принимают,
  // и конфигурация его запрещает (§14.4).
  app.enableCors({
    origin: [...config.http.corsOrigins],
    credentials: true,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      CSRF_HEADER,
      PLAYER_ID_HEADER,
      'X-Request-Id',
    ],
    exposedHeaders: ['X-Request-Id', 'Retry-After'],
    maxAge: CORS_PREFLIGHT_MAX_AGE_SECONDS,
  });
  // Тело — только JSON (§26.4): форма с чужого сайта (login CSRF, §23.8) получает 415 до разбора.
  app.use(requireJsonBody());
  // Лимит тела (§26.4): больше — 413 PAYLOAD_TOO_LARGE. Парсер с тем же именем, что у Nest,
  // поэтому стандартный (с лимитом 100kb) не регистрируется повторно. Парсер urlencoded,
  // который Nest добавляет сам, до тела формы не доходит: его отклоняет requireJsonBody.
  expressApp.useBodyParser('json', { limit: config.http.bodyLimit });
  // DTO-валидация (§26.5): лишние поля → 400, неявных преобразований типов нет (деньги — строки).
  app.useGlobalPipes(createValidationPipe());

  app.setGlobalPrefix('api', {
    exclude: [
      { path: 'health/live', method: RequestMethod.GET },
      { path: 'health/ready', method: RequestMethod.GET },
    ],
  });
  app.enableVersioning({ type: VersioningType.URI });

  if (!config.swaggerEnabled) {
    return;
  }
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Tournament Betting Service')
      .setDescription(
        'Leaderboard API турнира на ставках. Очки начисляются событиями bet.settled ' +
          'и отменяются событиями bet.rollback из RabbitMQ (exchange bet.events). ' +
          'Контракты событий: схемы BetSettledEventDto и BetRollbackEventDto. ' +
          'Аутентификация: access token (Authorization: Bearer) и refresh token в HttpOnly cookie.',
      )
      .setVersion('1.0.0')
      .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' })
      .addCookieAuth(config.auth.cookieName)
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
  if (config.leaderboard.playerHeaderTestMode) {
    logger.warn(
      { nodeEnv: config.nodeEnv },
      'Leaderboard test mode is on: X-Player-Id without an access token picks the viewer',
      'Bootstrap',
    );
  }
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
