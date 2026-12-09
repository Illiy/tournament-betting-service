import Joi from 'joi';

import { parseCurrencyRates } from './currency-rates.config';

export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/** Переменные окружения после проверки и приведения типов. */
export interface EnvironmentVariables {
  NODE_ENV: 'development' | 'production' | 'test';
  SERVICE_NAME: string;
  PORT: number;
  METRICS_PORT: number;
  LOG_LEVEL: LogLevel;
  SHUTDOWN_TIMEOUT_MS: number;
  DATABASE_URL: string;
  DATABASE_POOL_MAX: number;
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

  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgresql', 'postgres'] })
    .required(),
  DATABASE_POOL_MAX: Joi.number().integer().min(1).max(200).default(10),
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
});
