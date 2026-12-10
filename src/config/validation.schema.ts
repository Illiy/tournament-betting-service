import Joi from 'joi';

import { parseCurrencyRates } from './currency-rates.config';

export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/** Consumers процесса: bet.settled.queue и bet.rollback.queue. */
const CONSUMER_COUNT = 2;

/** Переменные окружения после проверки и приведения типов. */
export interface EnvironmentVariables {
  NODE_ENV: 'development' | 'production' | 'test';
  SERVICE_NAME: string;
  PORT: number;
  METRICS_PORT: number;
  LOG_LEVEL: LogLevel;
  SHUTDOWN_TIMEOUT_MS: number;
  SWAGGER_ENABLED: boolean;
  DATABASE_URL: string;
  DATABASE_POOL_MAX: number;
  DATABASE_API_POOL_MAX: number;
  DATABASE_LOCK_TIMEOUT_MS: number;
  DATABASE_STATEMENT_TIMEOUT_MS: number;
  DATABASE_TRANSACTION_MAX_RETRIES: number;
  RABBITMQ_URL: string;
  RABBITMQ_PREFETCH: number;
  RABBITMQ_MAX_RETRIES: number;
  RABBITMQ_RETRY_DELAY_MS: number;
  CURRENCY_RATES_USD: string;
}

/**
 * Проверка переменных окружения при старте (@nestjs/config + Joi).
 * Приложение не запускается с некорректной конфигурацией.
 */
export const validationSchema = Joi.object<EnvironmentVariables>({
  NODE_ENV: Joi.string().valid('development', 'production', 'test').default('development'),
  SERVICE_NAME: Joi.string().trim().min(1).default('tournament-betting'),
  PORT: Joi.number().port().default(3000),
  METRICS_PORT: Joi.number().port().default(9464),
  LOG_LEVEL: Joi.string()
    .valid(...LOG_LEVELS)
    .default('info'),
  SHUTDOWN_TIMEOUT_MS: Joi.number().integer().min(0).default(15000),
  // Swagger UI и OpenAPI JSON: по умолчанию выключены при NODE_ENV=production.
  SWAGGER_ENABLED: Joi.boolean().default(
    (env: Partial<EnvironmentVariables>) => env.NODE_ENV !== 'production',
  ),

  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgresql', 'postgres'] })
    .required(),
  // Пул обработки событий: на каждое сообщение в обработке — одно соединение (DEC-036).
  DATABASE_POOL_MAX: Joi.number().integer().min(1).max(200).default(20),
  // Отдельный пул HTTP API и health checks: обработка событий не может его занять.
  DATABASE_API_POOL_MAX: Joi.number().integer().min(1).max(200).default(10),
  // Таймауты на стороне PostgreSQL; 0 — без ограничения.
  DATABASE_LOCK_TIMEOUT_MS: Joi.number().integer().min(0).max(3_600_000).default(5000),
  DATABASE_STATEMENT_TIMEOUT_MS: Joi.number().integer().min(0).max(3_600_000).default(10000),
  DATABASE_TRANSACTION_MAX_RETRIES: Joi.number().integer().min(0).max(10).default(3),

  RABBITMQ_URL: Joi.string()
    .uri({ scheme: ['amqp', 'amqps'] })
    .required(),
  RABBITMQ_PREFETCH: Joi.number().integer().min(1).max(1000).default(10),
  RABBITMQ_MAX_RETRIES: Joi.number().integer().min(0).max(100).default(5),
  RABBITMQ_RETRY_DELAY_MS: Joi.number().integer().min(1).max(86_400_000).default(10000),

  CURRENCY_RATES_USD: Joi.string()
    .required()
    .custom((value: string) => {
      parseCurrencyRates(value);
      return value;
    }, 'currency rates'),
})
  // Каждое неподтверждённое сообщение обрабатывается в своей транзакции: два consumer'а держат
  // до 2 × RABBITMQ_PREFETCH транзакций. Меньший пул заставил бы сообщения ждать соединения.
  .custom((env: EnvironmentVariables, helpers) => {
    const required = CONSUMER_COUNT * env.RABBITMQ_PREFETCH;
    if (env.DATABASE_POOL_MAX < required) {
      return helpers.message({
        custom: `"DATABASE_POOL_MAX" must be at least ${CONSUMER_COUNT} × RABBITMQ_PREFETCH (${required}): every message in flight needs its own connection`,
      });
    }
    return env;
  }, 'pool size for consumers');
