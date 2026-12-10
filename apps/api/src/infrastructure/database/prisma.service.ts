import { Inject, Injectable, Optional, type OnApplicationShutdown } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { Pool, type PoolConfig } from 'pg';

import { appConfig } from '../../config/configuration';
import { describeError } from '../../common/utils/sanitize.util';
import { MetricsService } from '../metrics/metrics.service';
import { PrismaClient } from './generated/prisma/client';

/** Время ожидания свободного соединения из пула. По истечении — временная ошибка. */
const CONNECTION_TIMEOUT_MS = 5_000;
const IDLE_CONNECTION_TIMEOUT_MS = 30_000;
/**
 * TCP keepalive: «молча» оборванное соединение (сеть, NAT, перезапуск хоста) обнаруживается
 * за десятки секунд, а не через системные два часа.
 */
const KEEPALIVE_INITIAL_DELAY_MS = 10_000;
/**
 * PostgreSQL сам закроет сессию, в которой транзакция простаивает дольше этого времени:
 * зависшая транзакция не держит блокировки строк бесконечно. Обычная транзакция сервиса
 * выполняет запросы подряд и простаивает миллисекунды.
 */
const IDLE_IN_TRANSACTION_TIMEOUT_MS = 30_000;

/** Пулы соединений: обработка событий и HTTP API не конкурируют за соединения (DEC-036). */
export type DatabasePoolName = 'events' | 'api';

type AppConfig = ConfigType<typeof appConfig>;

/**
 * Prisma Client поверх собственных пулов node-postgres.
 *
 * - Сам сервис (`this`) — пул `events`: транзакции обработки событий RabbitMQ.
 * - `api` — пул `api`: чтение рейтинга HTTP API и проверка readiness.
 *
 * Пулы доступны напрямую, чтобы отдавать их состояние в метрики (§22.4).
 * Каждое соединение открывается с lock_timeout, statement_timeout и
 * idle_in_transaction_session_timeout: запрос, ждущий чужую блокировку, не держит
 * соединение дольше заданного времени.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnApplicationShutdown {
  readonly pool: Pool;
  readonly api: PrismaClient;
  readonly apiPool: Pool;

  constructor(
    @Inject(appConfig.KEY) config: AppConfig,
    @InjectPinoLogger(PrismaService.name) logger: PinoLogger,
    // Нет в процессах без /metrics (CLI-скрипты): там ошибки только логируются.
    @Optional() metrics?: MetricsService,
  ) {
    const pool = new Pool(poolConfig(config, 'events', config.database.poolMax));
    const apiPool = new Pool(poolConfig(config, 'api', config.database.apiPoolMax));
    // Обрыв соединения: у простаивающего клиента пула или посреди транзакции.
    // Транзакция при этом завершится ошибкой и будет обработана как временный сбой.
    const onConnectionError =
      (poolName: DatabasePoolName, state: 'idle' | 'active') => (error: Error) => {
        metrics?.databaseConnectionErrors.inc();
        logger.warn(
          { pool: poolName, connection: state, ...describeError(error) },
          'PostgreSQL connection error',
        );
      };
    super({
      adapter: new PrismaPg(pool, {
        onPoolError: onConnectionError('events', 'idle'),
        onConnectionError: onConnectionError('events', 'active'),
      }),
    });
    this.pool = pool;
    this.apiPool = apiPool;
    this.api = new PrismaClient({
      adapter: new PrismaPg(apiPool, {
        onPoolError: onConnectionError('api', 'idle'),
        onConnectionError: onConnectionError('api', 'active'),
      }),
    });
  }

  /** Пул по имени: для метрик. */
  poolOf(name: DatabasePoolName): Pool {
    return name === 'events' ? this.pool : this.apiPool;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
    await this.api.$disconnect();
    await this.pool.end();
    await this.apiPool.end();
  }
}

function poolConfig(config: AppConfig, name: DatabasePoolName, max: number): PoolConfig {
  const { lockTimeoutMs, statementTimeoutMs } = config.database;
  return {
    connectionString: config.database.url,
    max,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: IDLE_CONNECTION_TIMEOUT_MS,
    // Имя пула видно в pg_stat_activity: понятно, кто держит соединение или блокировку.
    application_name: `${config.serviceName}:${name}`,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
    idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_TIMEOUT_MS,
    // 0 в настройках — ограничения нет: параметр не передаётся, действует значение сервера.
    ...(lockTimeoutMs > 0 ? { lock_timeout: lockTimeoutMs } : {}),
    ...(statementTimeoutMs > 0 ? { statement_timeout: statementTimeoutMs } : {}),
  };
}
