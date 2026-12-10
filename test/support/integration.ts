import type { Type } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';

import {
  appConfig,
  configModuleOptions,
  loadAppConfig,
} from '../../apps/api/src/config/configuration';
import { DatabaseModule } from '../../apps/api/src/infrastructure/database/database.module';
import { PrismaService } from '../../apps/api/src/infrastructure/database/prisma.service';
import { TransactionRunner } from '../../apps/api/src/infrastructure/database/transaction-runner.service';
import { LoggerModule } from '../../apps/api/src/infrastructure/logger/logger.module';
import { MetricsModule } from '../../apps/api/src/infrastructure/metrics/metrics.module';
import { MetricsServer } from '../../apps/api/src/infrastructure/metrics/metrics.server';
import { BetsRepository } from '../../apps/api/src/modules/bets/bets.repository';
import { BetsService } from '../../apps/api/src/modules/bets/bets.service';
import { PlayerScoresRepository } from '../../apps/api/src/modules/bets/player-scores.repository';
import { PlayersRepository } from '../../apps/api/src/modules/bets/players.repository';
import { ScoreLedgerRepository } from '../../apps/api/src/modules/bets/score-ledger.repository';
import { BetRollbackHandler } from '../../apps/api/src/modules/events/handlers/bet-rollback.handler';
import { BetSettledHandler } from '../../apps/api/src/modules/events/handlers/bet-settled.handler';
import { ProcessedEventsRepository } from '../../apps/api/src/modules/events/processed-events.repository';
import { LeaderboardRepository } from '../../apps/api/src/modules/leaderboard/leaderboard.repository';
import { LeaderboardService } from '../../apps/api/src/modules/leaderboard/leaderboard.service';
import { CurrencyRateSnapshotService } from '../../apps/api/src/modules/scoring/currency-rate-snapshot.service';
import { ScoringModule } from '../../apps/api/src/modules/scoring/scoring.module';
import { capturedLogs, type LogCapture, logCaptureModule } from './log-capture';
import { scrapeMetrics } from './metrics';

export type ProviderOverride =
  | { provide: Type<unknown>; useClass: Type<unknown> }
  | { provide: Type<unknown>; useValue: unknown };

export interface IntegrationOptions {
  /** Подмена репозиториев тестовыми failpoints. */
  overrides?: ProviderOverride[];
  /**
   * Переопределение переменных окружения для этого экземпляра (например, курсов валют).
   * Другой набор CURRENCY_RATES_USD требует более позднего CURRENCY_RATES_EFFECTIVE_FROM
   * (snapshots неизменяемы); после теста — removeTestRateSnapshots.
   */
  env?: Record<string, string>;
}

/**
 * Бизнес-слой Worker на реальном PostgreSQL без RabbitMQ: обработчики событий,
 * репозитории, TransactionRunner, snapshots курсов и Leaderboard — те же классы, что в
 * приложении. При инициализации, как Worker, регистрирует snapshot курсов конфигурации.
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

  get rates(): CurrencyRateSnapshotService {
    return this.moduleRef.get(CurrencyRateSnapshotService);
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
      // Конфигурация Worker-процесса: обработчики событий работают в Worker (§33.2).
      ConfigModule.forRoot(configModuleOptions('worker')),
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
      PlayersRepository,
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
      .useValue(loadAppConfig({ ...process.env, ...options.env }, 'worker'));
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
