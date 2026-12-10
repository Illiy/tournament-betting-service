import { registerAs } from '@nestjs/config';

import { type CurrencyRates, parseCurrencyRates } from './currency-rates.config';
import { type EnvironmentVariables, type LogLevel, validationSchema } from './validation.schema';

export type { LogLevel } from './validation.schema';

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
    maxRetries: number;
    retryDelayMs: number;
  };
  currencyRates: CurrencyRates;
}

/** Строит типизированную конфигурацию из переменных окружения. */
export function loadAppConfig(env: NodeJS.ProcessEnv): AppConfig {
  const result = validationSchema.validate(env, {
    allowUnknown: true,
    abortEarly: false,
    convert: true,
  });
  if (result.error) {
    throw new Error(`Invalid configuration: ${result.error.message}`);
  }
  const validated = result.value;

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
      maxRetries: validated.RABBITMQ_MAX_RETRIES,
      retryDelayMs: validated.RABBITMQ_RETRY_DELAY_MS,
    },
    currencyRates: parseCurrencyRates(validated.CURRENCY_RATES_USD),
  };
}

export const appConfig = registerAs('app', () => loadAppConfig(process.env));

/** Общие параметры ConfigModule для приложения и CLI-скриптов. */
export function configModuleOptions() {
  return {
    isGlobal: true,
    cache: true,
    load: [appConfig],
    // Тесты получают окружение из .env.test, приложение — из .env (если файл есть).
    envFilePath: process.env.NODE_ENV === 'test' ? '.env.test' : '.env',
    validationSchema,
    validationOptions: { allowUnknown: true, abortEarly: false },
  };
}
