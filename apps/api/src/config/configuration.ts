import { registerAs } from '@nestjs/config';

import {
  type CurrencyRates,
  type CurrencyScales,
  parseCurrencyRates,
  parseCurrencyScales,
} from './currency-rates.config';
import { parseTrustProxy, type TrustProxy } from './trust-proxy.config';
import {
  type EnvironmentVariables,
  type LogLevel,
  type ProcessKind,
  type SameSite,
  validationSchema,
} from './validation.schema';

export type { LogLevel, ProcessKind, SameSite } from './validation.schema';
export type { TrustProxy } from './trust-proxy.config';

export interface AppConfig {
  nodeEnv: EnvironmentVariables['NODE_ENV'];
  serviceName: string;
  port: number;
  metricsPort: number;
  logLevel: LogLevel;
  shutdownTimeoutMs: number;
  /** Публиковать Swagger UI (`/api/docs`) и OpenAPI JSON (`/api/docs-json`). */
  swaggerEnabled: boolean;
  database: {
    url: string;
    /** Пул обработки событий. */
    poolMax: number;
    /** Пул HTTP API и health checks. */
    apiPoolMax: number;
    /** lock_timeout PostgreSQL, мс; 0 — без ограничения. */
    lockTimeoutMs: number;
    /** statement_timeout PostgreSQL, мс; 0 — без ограничения. */
    statementTimeoutMs: number;
    transactionMaxRetries: number;
  };
  rabbitmq: {
    url: string;
    prefetch: number;
    /** Задержки ограниченного retry (§29.1); их число — максимум повторов до DLQ. */
    retryDelaysMs: readonly number[];
    /** Management API для dev-tools (глубина очередей); undefined — не настроен. */
    managementUrl: string | undefined;
  };
  currencyRates: CurrencyRates;
  /** Допустимое число дробных знаков входной суммы по валюте (§25.5). */
  currencyScales: CurrencyScales;
  /** Момент, с которого действует текущий набор курсов (§28.3). */
  currencyRatesEffectiveFrom: Date;
  worker: {
    /** Порт health/readiness Worker-процесса. */
    port: number;
    metricsPort: number;
    diagnosticsRetentionHours: number;
  };
  auth: {
    jwtIssuer: string;
    jwtAudience: string;
    jwtAccessTtlSeconds: number;
    jwtAlgorithm: 'HS256';
    /** Пустая строка у процессов, которые токены не выпускают и не проверяют (Worker, CLI). */
    jwtSecret: string;
    refreshTokenTtlDays: number;
    cookieName: string;
    cookieSecure: boolean;
    cookieSameSite: SameSite;
    rateLimitTtlSeconds: number;
    rateLimitMaxAttempts: number;
    loginMaxFailures: number;
    loginLockoutSeconds: number;
  };
  http: {
    corsOrigins: readonly string[];
    bodyLimit: string;
    /** `trust proxy` Express: от него зависят req.ip, rate limit и IP сессий. */
    trustProxy: TrustProxy;
  };
  devTools: {
    enabled: boolean;
    batchMax: number;
  };
  leaderboard: {
    /** Требовать X-Player-Id (совместимость с исходным контрактом, §10.1). */
    requirePlayerHeader: boolean;
    /**
     * Тестовый режим (§10.1): запрос без access token, только с X-Player-Id, смотрит рейтинг от
     * имени этого игрока. Включается явно; при NODE_ENV=production конфигурация его не принимает.
     */
    playerHeaderTestMode: boolean;
  };
}

/** Строит типизированную конфигурацию из переменных окружения. */
export function loadAppConfig(env: NodeJS.ProcessEnv, kind: ProcessKind = 'api'): AppConfig {
  const result = validationSchema.validate(env, {
    allowUnknown: true,
    abortEarly: false,
    convert: true,
    context: { kind },
  });
  if (result.error) {
    throw new Error(`Invalid configuration: ${result.error.message}`);
  }
  const validated = result.value;
  const currencyRates = parseCurrencyRates(validated.CURRENCY_RATES_USD);

  return {
    nodeEnv: validated.NODE_ENV,
    serviceName: validated.SERVICE_NAME,
    port: validated.PORT,
    metricsPort: validated.METRICS_PORT,
    logLevel: validated.LOG_LEVEL,
    shutdownTimeoutMs: validated.SHUTDOWN_TIMEOUT_MS,
    swaggerEnabled: validated.SWAGGER_ENABLED,
    database: {
      url: validated.DATABASE_URL,
      poolMax: validated.DATABASE_POOL_MAX,
      apiPoolMax: validated.DATABASE_API_POOL_MAX,
      lockTimeoutMs: validated.DATABASE_LOCK_TIMEOUT_MS,
      statementTimeoutMs: validated.DATABASE_STATEMENT_TIMEOUT_MS,
      transactionMaxRetries: validated.DATABASE_TRANSACTION_MAX_RETRIES,
    },
    rabbitmq: {
      url: validated.RABBITMQ_URL,
      prefetch: validated.RABBITMQ_PREFETCH,
      retryDelaysMs: validated.RABBITMQ_RETRY_DELAYS_MS.split(',').map((value) =>
        Number.parseInt(value, 10),
      ),
      managementUrl: validated.RABBITMQ_MANAGEMENT_URL,
    },
    currencyRates,
    currencyScales: parseCurrencyScales(validated.CURRENCY_SCALES, currencyRates),
    currencyRatesEffectiveFrom: new Date(validated.CURRENCY_RATES_EFFECTIVE_FROM),
    worker: {
      port: validated.WORKER_PORT,
      metricsPort: validated.WORKER_METRICS_PORT,
      diagnosticsRetentionHours: validated.EVENT_DIAGNOSTICS_RETENTION_HOURS,
    },
    auth: {
      jwtIssuer: validated.JWT_ISSUER,
      jwtAudience: validated.JWT_AUDIENCE,
      jwtAccessTtlSeconds: validated.JWT_ACCESS_TTL_SECONDS,
      jwtAlgorithm: validated.JWT_ALGORITHM,
      jwtSecret: validated.JWT_SECRET,
      refreshTokenTtlDays: validated.REFRESH_TOKEN_TTL_DAYS,
      cookieName: validated.AUTH_COOKIE_NAME,
      cookieSecure: validated.AUTH_COOKIE_SECURE,
      cookieSameSite: validated.AUTH_COOKIE_SAME_SITE,
      rateLimitTtlSeconds: validated.AUTH_RATE_LIMIT_TTL_SECONDS,
      rateLimitMaxAttempts: validated.AUTH_RATE_LIMIT_MAX_ATTEMPTS,
      loginMaxFailures: validated.AUTH_LOGIN_MAX_FAILURES,
      loginLockoutSeconds: validated.AUTH_LOGIN_LOCKOUT_SECONDS,
    },
    http: {
      corsOrigins: validated.CORS_ORIGINS.split(','),
      bodyLimit: validated.HTTP_BODY_LIMIT,
      trustProxy: parseTrustProxy(validated.TRUST_PROXY),
    },
    devTools: {
      enabled: validated.DEV_TOOLS_ENABLED,
      batchMax: validated.DEV_TOOLS_BATCH_MAX,
    },
    leaderboard: {
      requirePlayerHeader: validated.LEADERBOARD_REQUIRE_PLAYER_HEADER,
      playerHeaderTestMode: validated.LEADERBOARD_PLAYER_HEADER_TEST_MODE,
    },
  };
}

/** Конфигурация API-процесса: JWT_SECRET обязателен. */
export const appConfig = registerAs('app', () => loadAppConfig(process.env, 'api'));

/**
 * Конфигурация Worker-процесса и CLI. Тот же namespace 'app': общий код получает её через
 * appConfig.KEY, а секреты API (JWT_SECRET) процессу не нужны (§33.2).
 */
export const workerAppConfig = registerAs('app', () => loadAppConfig(process.env, 'worker'));

/** Общие параметры ConfigModule: API — appConfig, Worker и CLI — workerAppConfig. */
export function configModuleOptions(kind: ProcessKind = 'api') {
  return {
    isGlobal: true,
    cache: true,
    load: [kind === 'api' ? appConfig : workerAppConfig],
    // Тесты получают окружение из .env.test, приложение — из .env (если файл есть).
    envFilePath: process.env.NODE_ENV === 'test' ? '.env.test' : '.env',
    validationSchema,
    validationOptions: { allowUnknown: true, abortEarly: false, context: { kind } },
  };
}
