import type { Type } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';

import { appConfig, configModuleOptions, loadAppConfig } from '../../src/config/configuration';
import { DatabaseModule } from '../../src/infrastructure/database/database.module';
import { PrismaService } from '../../src/infrastructure/database/prisma.service';
import { TransactionRunner } from '../../src/infrastructure/database/transaction-runner.service';
import { LoggerModule } from '../../src/infrastructure/logger/logger.module';
import { MetricsModule } from '../../src/infrastructure/metrics/metrics.module';
import { MetricsServer } from '../../src/infrastructure/metrics/metrics.server';
import { BetsRepository } from '../../src/modules/bets/bets.repository';
import { BetsService } from '../../src/modules/bets/bets.service';
import { PlayerScoresRepository } from '../../src/modules/bets/player-scores.repository';
import { ScoreLedgerRepository } from '../../src/modules/bets/score-ledger.repository';
import { BetRollbackHandler } from '../../src/modules/events/handlers/bet-rollback.handler';
import { BetSettledHandler } from '../../src/modules/events/handlers/bet-settled.handler';
import { ProcessedEventsRepository } from '../../src/modules/events/processed-events.repository';
import { LeaderboardRepository } from '../../src/modules/leaderboard/leaderboard.repository';
import { LeaderboardService } from '../../src/modules/leaderboard/leaderboard.service';
import { ScoringModule } from '../../src/modules/scoring/scoring.module';
import { capturedLogs, type LogCapture, logCaptureModule } from './log-capture';
import { scrapeMetrics } from './metrics';

export type ProviderOverride =
  | { provide: Type<unknown>; useClass: Type<unknown> }
  | { provide: Type<unknown>; useValue: unknown };

export interface IntegrationOptions {
  /** Подмена репозиториев тестовыми failpoints. */
  overrides?: ProviderOverride[];
  /** Переопределение переменных окружения для этого экземпляра (например, курсов валют). */
  env?: Record<string, string>;
}

/**
 * Бизнес-слой на реальном PostgreSQL без RabbitMQ: обработчики событий,
 * репозитории, TransactionRunner и Leaderboard — те же классы, что в приложении.
 */
export class IntegrationContext {
  constructor(
    readonly moduleRef: TestingModule,
    readonly logs: LogCapture,
  ) {}

  get prisma(): PrismaService {
    return this.moduleRef.get(PrismaService);
  }

  get settled(): BetSettledHandler {
    return this.moduleRef.get(BetSettledHandler);
  }

  get rollback(): BetRollbackHandler {
    return this.moduleRef.get(BetRollbackHandler);
  }

  get leaderboard(): LeaderboardService {
    return this.moduleRef.get(LeaderboardService);
  }

  get transactions(): TransactionRunner {
    return this.moduleRef.get(TransactionRunner);
  }

  get<T>(type: Type<T>): T {
    return this.moduleRef.get(type);
  }

  async metrics(): Promise<string> {
    const port = this.moduleRef.get(MetricsServer).port;
    if (port === undefined) {
      throw new Error('Metrics server is not listening');
    }
    return scrapeMetrics(port);
  }

  async close(): Promise<void> {
    await this.moduleRef.close();
  }
}

export async function createIntegrationContext(
  options: IntegrationOptions = {},
): Promise<IntegrationContext> {
  const logs = capturedLogs;
  let builder = Test.createTestingModule({
    imports: [
      ConfigModule.forRoot(configModuleOptions()),
      logCaptureModule(logs),
      LoggerModule.forRoot(),
      MetricsModule,
      DatabaseModule,
      ScoringModule,
    ],
    providers: [
      BetsService,
      BetsRepository,
      ScoreLedgerRepository,
      PlayerScoresRepository,
      ProcessedEventsRepository,
      BetSettledHandler,
      BetRollbackHandler,
      LeaderboardRepository,
      LeaderboardService,
    ],
  });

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
  await moduleRef.init();
  return new IntegrationContext(moduleRef, logs);
}

/** Отдельный контекст (например, с failpoint) на время одного сценария; закрывается всегда. */
export async function withIntegrationContext<T>(
  options: IntegrationOptions,
  run: (ctx: IntegrationContext) => Promise<T>,
): Promise<T> {
  const ctx = await createIntegrationContext(options);
  try {
    return await run(ctx);
  } finally {
    await ctx.close();
  }
}

/** Ошибка, с которой завершилась операция; если операция выполнилась, тест падает. */
export async function failureOf(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the operation to fail');
}
