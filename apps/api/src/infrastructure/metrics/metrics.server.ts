import { createServer, type Server } from 'node:http';

import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { type AppConfig, appConfig } from '../../config/configuration';
import { describeError } from '../../common/utils/sanitize.util';
import { MetricsService } from './metrics.service';

/** Процесс, метрики которого отдаёт сервер. */
export type MetricsComponent = 'api' | 'worker';

export interface MetricsServerOptions {
  component: MetricsComponent;
  /** Порт /metrics процесса: METRICS_PORT у API, WORKER_METRICS_PORT у Worker. */
  port: (config: AppConfig) => number;
}

/** Токен параметров сервера метрик: задаёт MetricsModule.forApi() / MetricsModule.forWorker(). */
export const METRICS_SERVER_OPTIONS = Symbol('METRICS_SERVER_OPTIONS');

/**
 * Отдельный HTTP-сервер для `GET /metrics`: API — на METRICS_PORT, Worker — на
 * WORKER_METRICS_PORT. Порт не публикуется наружу: в docker-compose его читает только
 * Prometheus во внутренней сети (§22.10: не открывать /metrics публичному интернету).
 */
@Injectable()
export class MetricsServer implements OnApplicationBootstrap, OnApplicationShutdown {
  private server?: Server;

  /** Фактический порт (в тестах METRICS_PORT=0 — свободный порт выбирает ОС). */
  get port(): number | undefined {
    const address = this.server?.address();
    return typeof address === 'object' && address !== null ? address.port : undefined;
  }

  constructor(
    @Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>,
    private readonly metrics: MetricsService,
    @InjectPinoLogger(MetricsServer.name) private readonly logger: PinoLogger,
    @Inject(METRICS_SERVER_OPTIONS) private readonly options: MetricsServerOptions,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const server = createServer((request, response) => {
      if (request.method !== 'GET' || request.url !== '/metrics') {
        response.writeHead(404).end();
        return;
      }
      this.metrics
        .render()
        .then((body) => {
          response.writeHead(200, { 'Content-Type': this.metrics.contentType });
          response.end(body);
        })
        .catch((error: unknown) => {
          this.logger.error({ ...describeError(error) }, 'Failed to render metrics');
          response.writeHead(500).end();
        });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port(this.config), () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.logger.info(
      { port: this.port, component: this.options.component },
      'Metrics endpoint started',
    );
  }

  async onApplicationShutdown(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    this.server = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
