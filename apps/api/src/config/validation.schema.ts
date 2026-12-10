import Joi from 'joi';

import { parseCurrencyRates, parseCurrencyScales } from './currency-rates.config';
import { parseTrustProxy } from './trust-proxy.config';

export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/** Процесс, конфигурацию которого проверяем (§33.2): у API и Worker разные обязательные значения. */
export type ProcessKind = 'api' | 'worker' | 'cli';

export const SAME_SITE_VALUES = ['lax', 'strict', 'none'] as const;
export type SameSite = (typeof SAME_SITE_VALUES)[number];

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
  RABBITMQ_RETRY_DELAYS_MS: string;
  RABBITMQ_MANAGEMENT_URL?: string;
  CURRENCY_RATES_USD: string;
  CURRENCY_SCALES: string;
  CURRENCY_RATES_EFFECTIVE_FROM: string;
  WORKER_PORT: number;
  WORKER_METRICS_PORT: number;
  EVENT_DIAGNOSTICS_RETENTION_HOURS: number;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  JWT_ACCESS_TTL_SECONDS: number;
  JWT_ALGORITHM: 'HS256';
  JWT_SECRET: string;
  REFRESH_TOKEN_TTL_DAYS: number;
  AUTH_COOKIE_NAME: string;
  AUTH_COOKIE_SECURE: boolean;
  AUTH_COOKIE_SAME_SITE: SameSite;
  AUTH_RATE_LIMIT_TTL_SECONDS: number;
  AUTH_RATE_LIMIT_MAX_ATTEMPTS: number;
  AUTH_LOGIN_MAX_FAILURES: number;
  AUTH_LOGIN_LOCKOUT_SECONDS: number;
  CORS_ORIGINS: string;
  HTTP_BODY_LIMIT: string;
  TRUST_PROXY: string;
  DEV_TOOLS_ENABLED: boolean;
  DEV_TOOLS_BATCH_MAX: number;
  LEADERBOARD_REQUIRE_PLAYER_HEADER: boolean;
  LEADERBOARD_PLAYER_HEADER_TEST_MODE: boolean;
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
  // Последовательная обработка (§27.5, DEC v1.4): одно сообщение в работе на процесс.
  // Строго последовательная обработка общей очереди (§27.5): одно неподтверждённое сообщение.
  // Значение больше 1 позволило бы брокеру выдать consumer'у несколько сообщений сразу,
  // поэтому другие значения отклоняются при старте (consumer к тому же обрабатывает их по одному).
  RABBITMQ_PREFETCH: Joi.number().integer().valid(1).default(1).messages({
    'any.only': '"RABBITMQ_PREFETCH" must be 1: bet events are processed strictly one at a time',
  }),
  // Задержки ограниченного retry (§29.1): число задержек = число повторов, затем DLQ.
  RABBITMQ_RETRY_DELAYS_MS: Joi.string()
    .trim()
    .pattern(/^\d+(,\d+)*$/)
    .default('5000,30000,120000'),
  // Management API RabbitMQ для глубины очередей в dev-tools; вызывается только сервером (§24.3).
  RABBITMQ_MANAGEMENT_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .optional(),

  CURRENCY_RATES_USD: Joi.string()
    .required()
    .custom((value: string) => {
      parseCurrencyRates(value);
      return value;
    }, 'currency rates'),
  // Допустимое число дробных знаков входной суммы по валюте (§25.5).
  CURRENCY_SCALES: Joi.string().trim().default('USD:2,EUR:2,THB:2,BTC:8'),
  // С какого момента действует набор курсов (§28.3): новая версия snapshot — только с более поздним.
  // Смещение (Z или ±hh:mm) обязательно: время без смещения читалось бы в часовом поясе процесса,
  // и два процесса в разных поясах получили бы разные версии snapshot. convert выключен, чтобы
  // isoDate не превратил строку в UTC до проверки смещения.
  CURRENCY_RATES_EFFECTIVE_FROM: Joi.string()
    .isoDate()
    .pattern(/(?:Z|[+-]\d{2}:\d{2})$/, { name: 'ISO 8601 with a Z or ±hh:mm offset' })
    .prefs({ convert: false })
    .default('2026-01-01T00:00:00.000Z'),

  // Worker: health/readiness и /metrics на внутренних портах.
  WORKER_PORT: Joi.number().port().default(3002),
  WORKER_METRICS_PORT: Joi.number().port().default(9465),
  EVENT_DIAGNOSTICS_RETENTION_HOURS: Joi.number().integer().min(1).max(8760).default(72),

  // IAM (§23.14). Секрет подписи обязателен только API; безопасного значения по умолчанию нет.
  JWT_ISSUER: Joi.string().trim().min(1).default('tournament-betting'),
  JWT_AUDIENCE: Joi.string().trim().min(1).default('tournament-betting-api'),
  JWT_ACCESS_TTL_SECONDS: Joi.number().integer().min(60).max(3600).default(900),
  JWT_ALGORITHM: Joi.string().valid('HS256').default('HS256'),
  // Заглушка вида <...> из .env.example длиннее 32 символов: скопированный без правки .env
  // прошёл бы проверку длины с общеизвестным секретом. Текст ошибки не содержит значения.
  JWT_SECRET: Joi.when('$kind', {
    is: 'api',
    then: Joi.string()
      .min(32)
      .pattern(/^<.*>$/s, { name: 'placeholder', invert: true })
      .required()
      .messages({
        'string.pattern.invert.name':
          '"JWT_SECRET" is the .env.example placeholder: set a long random secret',
      }),
    otherwise: Joi.string().allow('').default(''),
  }),
  REFRESH_TOKEN_TTL_DAYS: Joi.number().integer().min(1).max(90).default(14),
  AUTH_COOKIE_NAME: Joi.string()
    .pattern(/^[A-Za-z0-9_-]+$/)
    .default('refresh_token'),
  AUTH_COOKIE_SECURE: Joi.boolean().default(true),
  AUTH_COOKIE_SAME_SITE: Joi.string()
    .valid(...SAME_SITE_VALUES)
    .default('lax'),
  AUTH_RATE_LIMIT_TTL_SECONDS: Joi.number().integer().min(1).max(86_400).default(60),
  AUTH_RATE_LIMIT_MAX_ATTEMPTS: Joi.number().integer().min(1).max(10_000).default(10),
  // Временная блокировка входа после серии неудачных попыток (§23.11).
  AUTH_LOGIN_MAX_FAILURES: Joi.number().integer().min(1).max(1000).default(5),
  AUTH_LOGIN_LOCKOUT_SECONDS: Joi.number().integer().min(1).max(86_400).default(900),

  // Разрешённые origins браузерных клиентов (§14.4, §23.8): без '*'.
  CORS_ORIGINS: Joi.string()
    .trim()
    .pattern(/^https?:\/\/[^,*\s]+(,https?:\/\/[^,*\s]+)*$/)
    .default('http://localhost:5173,http://localhost:5174'),
  HTTP_BODY_LIMIT: Joi.string()
    .pattern(/^\d+(b|kb|mb)$/)
    .default('100kb'),
  // Каким прокси доверять при определении IP клиента (rate limit, сессии): false (по умолчанию —
  // X-Forwarded-For не читается), число доверенных hop или список IP/CIDR через запятую.
  // true запрещено: клиент подставлял бы любой адрес и обходил rate limit.
  TRUST_PROXY: Joi.string()
    .trim()
    .default('false')
    .custom((value: string) => {
      parseTrustProxy(value);
      return value;
    }, 'trust proxy'),

  // Dev-tools (§24.4): по умолчанию выключены при NODE_ENV=production.
  DEV_TOOLS_ENABLED: Joi.boolean().default(
    (env: Partial<EnvironmentVariables>) => env.NODE_ENV !== 'production',
  ),
  DEV_TOOLS_BATCH_MAX: Joi.number().integer().min(1).max(1000).default(100),

  // Совместимость с исходным контрактом (§10.1): требовать X-Player-Id. По умолчанию заголовок
  // необязателен; если передан — обязан совпадать с JWT sub.
  LEADERBOARD_REQUIRE_PLAYER_HEADER: Joi.boolean().default(false),
  // Тестовый режим исходного контракта (§10.1): GET /api/v1/leaderboard без access token, игрок —
  // из X-Player-Id. Только явно и только не в production: «test mode, но не production bypass»
  // (DEC-076).
  LEADERBOARD_PLAYER_HEADER_TEST_MODE: Joi.boolean()
    .default(false)
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.valid(false).messages({
        'any.only':
          '"LEADERBOARD_PLAYER_HEADER_TEST_MODE" must be false when NODE_ENV=production: ' +
          'X-Player-Id alone never identifies a player in production',
      }),
    }),
}).custom((env: EnvironmentVariables) => {
  parseCurrencyScales(env.CURRENCY_SCALES, parseCurrencyRates(env.CURRENCY_RATES_USD));
  return env;
}, 'currency scales');
