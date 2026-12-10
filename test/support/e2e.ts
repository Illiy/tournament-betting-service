import type { Server } from 'node:http';

import type { DynamicModule, INestApplication, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Logger } from 'nestjs-pino';
import request from 'supertest';

import { AppModule } from '../../apps/api/src/app.module';
import { appConfig, loadAppConfig } from '../../apps/api/src/config/configuration';
import { PrismaService } from '../../apps/api/src/infrastructure/database/prisma.service';
import { MetricsServer } from '../../apps/api/src/infrastructure/metrics/metrics.server';
import { RabbitMQService } from '../../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import { configureApp } from '../../apps/api/src/main';
import { BetEventProducer } from '../../apps/api/src/modules/events/producers/bet-event.producer';
import type { LeaderboardResponseDto } from '../../apps/api/src/modules/leaderboard/dto/leaderboard-response.dto';
import { WorkerModule } from '../../apps/worker/src/worker.module';
import { playerScore } from './database';
import type { ProviderOverride } from './integration';
import { capturedLogs, type LogCapture, logCaptureModule } from './log-capture';
import { scrapeMetrics } from './metrics';
import { eventually } from './wait';

export interface E2eOptions {
  /** Переменные окружения обоих процессов поверх .env.test (адреса зависимостей, лимиты). */
  env?: Record<string, string>;
  /** Переменные окружения только API (поверх env). */
  apiEnv?: Record<string, string>;
  /** Переменные окружения только Worker-а (поверх env): курсы, точность валют, retry. */
  workerEnv?: Record<string, string>;
  /** Подмены провайдеров в обоих процессах (токен, которого в процессе нет, игнорируется). */
  overrides?: ProviderOverride[];
  /** Подмены только в API. */
  apiOverrides?: ProviderOverride[];
  /** Подмены только в Worker (failpoints обработчиков, репозиториев scoring). */
  workerOverrides?: ProviderOverride[];
  /** Ждать подписки consumer Worker-а перед началом теста (по умолчанию — да). */
  waitForConsumers?: boolean;
}

/** Параметры перезапуска Worker-а: остальное берётся из опций createE2eApp. */
export interface WorkerStartOptions {
  /**
   * Переменные окружения нового экземпляра поверх env и workerEnv из createE2eApp
   * (например, новые CURRENCY_RATES_USD и CURRENCY_RATES_EFFECTIVE_FROM).
   */
  env?: Record<string, string>;
  /** Подмены нового экземпляра вместо workerOverrides из createE2eApp (overrides остаются). */
  workerOverrides?: ProviderOverride[];
  /** Ждать подписки consumer-а (по умолчанию — да). */
  waitForConsumers?: boolean;
}

type ProcessKind = 'api' | 'worker';

/**
 * Оба процесса backend (§4.1) в одном процессе теста, на тестовых PostgreSQL и RabbitMQ:
 *   API    — AppModule и та же настройка HTTP, что в main.ts; слушает случайный порт;
 *   Worker — WorkerModule без HTTP: consumer bet.events.queue, свой /metrics.
 * Отличие от production одно: логи обоих процессов пишутся в память теста.
 */
export class E2eApp {
  private apiClosed = false;
  private workerClosed = false;

  constructor(
    readonly app: INestApplication,
    private workerApp: INestApplication,
    readonly logs: LogCapture,
    private readonly createWorker: (options: WorkerStartOptions) => Promise<INestApplication>,
  ) {}

  /** Приложение API (HTTP). */
  get api(): INestApplication {
    return this.app;
  }

  /** Приложение Worker: HTTP не слушает, обрабатывает события из RabbitMQ. */
  get worker(): INestApplication {
    return this.workerApp;
  }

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

  /** Порт /metrics API. */
  get metricsPort(): number {
    return metricsPortOf(this.app, 'API');
  }

  /** Порт /metrics Worker-а: метрики обработки событий и consumer-а — здесь. */
  get workerMetricsPort(): number {
    return metricsPortOf(this.workerApp, 'Worker');
  }

  /** Публикация событий тем же producer-ом, что у API (dev tools, §29). */
  get producer(): BetEventProducer {
    return this.app.get(BetEventProducer);
  }

  /** Пул PostgreSQL API: чтение состояния БД в проверках теста. */
  get prisma(): PrismaService {
    return this.app.get(PrismaService);
  }

  /** RabbitMQ Worker-а: consumer, пауза потребления, переподключение. */
  get rabbitmq(): RabbitMQService {
    return this.workerApp.get(RabbitMQService);
  }

  /** RabbitMQ API: только соединение публикации. */
  get apiRabbitmq(): RabbitMQService {
    return this.app.get(RabbitMQService);
  }

  /** Метрики API: HTTP, рейтинг, публикация, пулы API. */
  metrics(): Promise<string> {
    return scrapeMetrics(this.metricsPort);
  }

  /** Метрики Worker-а: обработка событий, DLQ, consumer, пулы Worker-а. */
  workerMetrics(): Promise<string> {
    return scrapeMetrics(this.workerMetricsPort);
  }

  /**
   * GET /api/v1/leaderboard с access token игрока. playerId передаётся заголовком X-Player-Id —
   * только для проверок совместимости, когда заголовок нужен явно.
   */
  async leaderboard(token: string, playerId?: string): Promise<LeaderboardResponseDto> {
    let call = this.http.get('/api/v1/leaderboard').set('Authorization', `Bearer ${token}`);
    if (playerId !== undefined) {
      call = call.set('X-Player-Id', playerId);
    }
    const response = await call;
    if (response.status !== 200) {
      throw new Error(`GET /api/v1/leaderboard returned ${response.status}`);
    }
    return response.body as LeaderboardResponseDto;
  }

  /** Счёт игрока по player_scores (строка, 6 знаков после точки); null — строки нет. */
  scoreOf(playerId: string): Promise<string | null> {
    return playerScore(this.prisma, playerId);
  }

  /** Ждёт, пока Worker доведёт счёт игрока в БД до ожидаемого. */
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

  /** Ждёт, пока consumer Worker-а подпишется на очередь событий. */
  async waitUntilConsuming(timeoutMs = 20_000): Promise<void> {
    await eventually(
      () => {
        if (!this.rabbitmq.isConsuming()) {
          throw new Error('Worker consumer is not subscribed');
        }
      },
      { timeoutMs },
    );
  }

  /** Останавливает Worker (graceful shutdown), API продолжает работать. */
  async stopWorker(): Promise<void> {
    if (this.workerClosed) {
      return;
    }
    this.workerClosed = true;
    await this.workerApp.close();
  }

  /**
   * Запускает новый экземпляр Worker-а — «перезапуск процесса»: текущий экземпляр, если он
   * работает, сначала останавливается. Новый экземпляр заново читает конфигурацию (курсы
   * валют, их версию) и регистрирует snapshot курсов при старте.
   */
  async startWorker(options: WorkerStartOptions = {}): Promise<void> {
    await this.stopWorker();
    this.workerApp = await this.createWorker(options);
    this.workerClosed = false;
    if (options.waitForConsumers !== false) {
      await this.waitUntilConsuming();
    }
  }

  /** То же, что startWorker: останавливает текущий Worker и запускает новый. */
  restartWorker(options: WorkerStartOptions = {}): Promise<void> {
    return this.startWorker(options);
  }

  /** Закрывает оба процесса; повторный вызов ничего не делает. */
  async close(): Promise<void> {
    try {
      if (!this.apiClosed) {
        this.apiClosed = true;
        await this.app.close();
      }
    } finally {
      await this.stopWorker();
    }
  }
}

function metricsPortOf(app: INestApplication, name: string): number {
  const port = app.get(MetricsServer).port;
  if (port === undefined) {
    throw new Error(`${name} metrics server is not listening`);
  }
  return port;
}

interface ProcessOptions {
  env: Record<string, string>;
  overrides: ProviderOverride[];
}

async function createProcess(
  kind: ProcessKind,
  root: Type<unknown> | DynamicModule,
  options: ProcessOptions,
): Promise<INestApplication> {
  let builder = Test.createTestingModule({ imports: [logCaptureModule(), root] });
  if (Object.keys(options.env).length > 0) {
    // API и Worker регистрируют конфигурацию под одним ключом ('app'), но проверяют её
    // по-разному (JWT_SECRET нужен только API).
    builder = builder
      .overrideProvider(appConfig.KEY)
      .useValue(loadAppConfig({ ...process.env, ...options.env }, kind));
  }
  for (const override of options.overrides) {
    builder =
      'useClass' in override
        ? builder.overrideProvider(override.provide).useClass(override.useClass)
        : builder.overrideProvider(override.provide).useValue(override.useValue);
  }

  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication({ bufferLogs: true });
  app.useLogger(app.get(Logger));
  return app;
}

/**
 * Поднимает API (HTTP на 127.0.0.1, случайный порт) и Worker (без HTTP). ScoringModule
 * и consumers есть только в Worker: у роли БД API нет записи scoring-таблиц (§31.4).
 */
export async function createE2eApp(options: E2eOptions = {}): Promise<E2eApp> {
  const createWorker = async (restart: WorkerStartOptions = {}): Promise<INestApplication> => {
    const worker = await createProcess('worker', WorkerModule, {
      env: { ...options.env, ...options.workerEnv, ...restart.env },
      overrides: [
        ...(options.overrides ?? []),
        ...(restart.workerOverrides ?? options.workerOverrides ?? []),
      ],
    });
    try {
      await worker.init();
    } catch (error) {
      await worker.close();
      throw error;
    }
    return worker;
  };

  const api = await createProcess('api', AppModule, {
    env: { ...options.env, ...options.apiEnv },
    overrides: [...(options.overrides ?? []), ...(options.apiOverrides ?? [])],
  });
  configureApp(api);
  await api.listen(0, '127.0.0.1');

  let worker: INestApplication;
  try {
    worker = await createWorker();
  } catch (error) {
    await api.close();
    throw error;
  }

  const e2e = new E2eApp(api, worker, capturedLogs, createWorker);
  if (options.waitForConsumers !== false) {
    try {
      await e2e.waitUntilConsuming();
    } catch (error) {
      await e2e.close();
      throw error;
    }
  }
  return e2e;
}
