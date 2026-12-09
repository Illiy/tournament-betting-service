import { Inject, Injectable, Optional, type OnApplicationShutdown } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { Pool } from 'pg';

import { appConfig } from '../../config/configuration';
import { describeError } from '../../common/utils/sanitize.util';
import { MetricsService } from '../metrics/metrics.service';
import { PrismaClient } from './generated/prisma/client';

/** Время ожидания свободного соединения из пула. По истечении — временная ошибка. */
const CONNECTION_TIMEOUT_MS = 5_000;

/**
 * Prisma Client поверх собственного пула node-postgres.
 * Пул доступен напрямую, чтобы отдавать его состояние в метрики (§22.4).
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnApplicationShutdown {
  readonly pool: Pool;

  constructor(
    @Inject(appConfig.KEY) config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(PrismaService.name) logger: PinoLogger,
    // Нет в процессах без /metrics (CLI-скрипты): там ошибки только логируются.
    @Optional() metrics?: MetricsService,
  ) {
    const pool = new Pool({
      connectionString: config.database.url,
      max: config.database.poolMax,
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: 30_000,
      application_name: config.serviceName,
    });
    // Обрыв соединения: у простаивающего клиента пула или посреди транзакции.
    // Транзакция при этом завершится ошибкой и будет обработана как временный сбой.
    const onConnectionError = (state: 'idle' | 'active') => (error: Error) => {
      metrics?.databaseConnectionErrors.inc();
      logger.warn({ connection: state, ...describeError(error) }, 'PostgreSQL connection error');
    };
    super({
      adapter: new PrismaPg(pool, {
        onPoolError: onConnectionError('idle'),
        onConnectionError: onConnectionError('active'),
      }),
    });
    this.pool = pool;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
    await this.pool.end();
  }
}
