import type { Server } from 'node:http';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Logger } from 'nestjs-pino';
import request from 'supertest';

import { AppModule } from '../../src/app.module';
import { appConfig, loadAppConfig } from '../../src/config/configuration';
import { PrismaService } from '../../src/infrastructure/database/prisma.service';
import { MetricsServer } from '../../src/infrastructure/metrics/metrics.server';
import { RabbitMQService } from '../../src/infrastructure/rabbitmq/rabbitmq.service';
import { configureApp } from '../../src/main';
import { BetEventProducer } from '../../src/modules/events/producers/bet-event.producer';
import type { LeaderboardResponseDto } from '../../src/modules/leaderboard/dto/leaderboard-response.dto';
import type { ProviderOverride } from './integration';
import { capturedLogs, type LogCapture, logCaptureModule } from './log-capture';
import { scrapeMetrics } from './metrics';
import { eventually } from './wait';

export interface E2eOptions {
  /** Переопределение переменных окружения этого экземпляра (курсы, адреса зависимостей). */
  env?: Record<string, string>;
  overrides?: ProviderOverride[];
  /** Ждать подписки consumers перед началом теста (по умолчанию — да). */
  waitForConsumers?: boolean;
}

/**
 * Приложение целиком — AppModule и та же настройка HTTP, что в main.ts, — на тестовых
 * PostgreSQL и RabbitMQ. Отличие от production одно: логи пишутся в память теста.
 */
export class E2eApp {
  constructor(
    readonly app: INestApplication,
    readonly logs: LogCapture,
  ) {}

  get server(): Server {
    return this.app.getHttpServer() as Server;
  }

  get http() {
    return request(this.server);
  }

  get apiPort(): number {
    const address = this.server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('API server is not listening');
    }
    return address.port;
  }

  get metricsPort(): number {
    const port = this.app.get(MetricsServer).port;
    if (port === undefined) {
      throw new Error('Metrics server is not listening');
    }
    return port;
  }

  get producer(): BetEventProducer {
    return this.app.get(BetEventProducer);
  }

  get prisma(): PrismaService {
    return this.app.get(PrismaService);
  }

  get rabbitmq(): RabbitMQService {
    return this.app.get(RabbitMQService);
  }

  metrics(): Promise<string> {
    return scrapeMetrics(this.metricsPort);
  }

  async leaderboard(playerId: string): Promise<LeaderboardResponseDto> {
    const response = await this.http.get('/api/v1/leaderboard').set('X-Player-Id', playerId);
    if (response.status !== 200) {
      throw new Error(`GET /api/v1/leaderboard returned ${response.status}`);
    }
    return response.body as LeaderboardResponseDto;
  }

  /** Счёт игрока по ответу API; null — игрока нет в рейтинге. */
  async scoreOf(playerId: string): Promise<string | null> {
    return (await this.leaderboard(playerId)).currentPlayer?.score ?? null;
  }

  /** Ждёт, пока API покажет ожидаемый счёт игрока. */
  async waitForScore(playerId: string, expected: string | null, timeoutMs = 15_000): Promise<void> {
    await eventually(
      async () => {
        const score = await this.scoreOf(playerId);
        if (score !== expected) {
          throw new Error(`Score of ${playerId} is ${score}, expected ${expected}`);
        }
      },
      { timeoutMs },
    );
  }

  async waitUntilConsuming(timeoutMs = 20_000): Promise<void> {
    await eventually(
      () => {
        if (!this.rabbitmq.isConsuming()) {
          throw new Error('Consumers are not subscribed');
        }
      },
      { timeoutMs },
    );
  }

  async close(): Promise<void> {
    await this.app.close();
  }
}

export async function createE2eApp(options: E2eOptions = {}): Promise<E2eApp> {
  let builder = Test.createTestingModule({ imports: [logCaptureModule(), AppModule] });
  if (options.env) {
    builder = builder
      .overrideProvider(appConfig.KEY)
      .useValue(loadAppConfig({ ...process.env, ...options.env }));
  }
  for (const override of options.overrides ?? []) {
    builder =
      'useClass' in override
        ? builder.overrideProvider(override.provide).useClass(override.useClass)
        : builder.overrideProvider(override.provide).useValue(override.useValue);
  }

  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication({ bufferLogs: true });
  app.useLogger(app.get(Logger));
  configureApp(app);
  await app.listen(0, '127.0.0.1');

  const e2e = new E2eApp(app, capturedLogs);
  if (options.waitForConsumers !== false) {
    await e2e.waitUntilConsuming();
  }
  return e2e;
}
