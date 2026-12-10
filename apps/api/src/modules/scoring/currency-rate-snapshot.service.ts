import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Gauge } from '@prometheus-io/client';
import Decimal from 'decimal.js';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { UnsupportedCurrencyError } from '../../common/exceptions/event-processing.exceptions';
import { appConfig } from '../../config/configuration';
import type { CurrencyRates } from '../../config/currency-rates.config';
import { backoffWithJitter, sleep } from '../../common/utils/sleep.util';
import { describeError } from '../../common/utils/sanitize.util';
import { classifyDatabaseError, sqlStateOf } from '../../infrastructure/database/database-errors';
import { Prisma } from '../../infrastructure/database/generated/prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import { MetricsService } from '../../infrastructure/metrics/metrics.service';
import {
  CurrencyRateSnapshotsRepository,
  type SnapshotRateRow,
} from './currency-rate-snapshots.repository';
import { rateConfigVersion } from './rate-config-version';
import { RateSnapshotConfigError, RateSnapshotNotFoundError } from './rate-snapshot.errors';

/** Курс, применённый к ставке: сохраняется в bets вместе с версией snapshot (§7.4, §28.2). */
export interface AppliedRate {
  /** USD за одну единицу валюты ставки; для USD — ровно 1. */
  rateToUsd: Decimal;
  /** Версия snapshot, действовавшего на settledAt. */
  rateConfigVersion: string;
}

/** Набор курсов из конфигурации процесса и его версия. */
export interface ConfiguredRateSnapshot {
  rateConfigVersion: string;
  effectiveFrom: Date;
  rates: CurrencyRates;
}

/** Итог регистрации snapshot при старте. */
export interface SnapshotRegistration {
  rateConfigVersion: string;
  effectiveFrom: Date;
  /** true — версию создал этот вызов; false — она уже была зарегистрирована. */
  created: boolean;
  /** Версия, действовавшая до новой (только при created = true). */
  previousVersion: string | null;
}

/** Метрика-«info»: версия курсов конфигурации процесса, значение всегда 1 (§28.2). */
export const RATE_CONFIG_INFO_METRIC = 'currency_rate_config_info';

const BASE_CURRENCY = 'USD';

/** Регистрация — короткая транзакция при старте; ожидание блокировки другого Worker включено. */
const REGISTRATION_MAX_WAIT_MS = 5_000;
const REGISTRATION_TIMEOUT_MS = 15_000;
/** PostgreSQL может подниматься одновременно с Worker: несколько попыток до отказа старта. */
const REGISTRATION_MAX_ATTEMPTS = 5;
const REGISTRATION_RETRY_BASE_MS = 200;
const REGISTRATION_RETRY_MAX_MS = 3_000;

/** unique_violation: ту же версию одновременно вставил процесс без advisory lock. */
const UNIQUE_VIOLATION = '23505';

/**
 * Неизменяемые snapshots курсов (§6.6, §28).
 *
 * При старте Worker регистрирует набор из CURRENCY_RATES_USD с моментом
 * CURRENCY_RATES_EFFECTIVE_FROM как новую версию; уже зарегистрированные версии не меняются.
 * При settlement курс выбирается по settledAt из истории версий в БД, а не из конфигурации
 * процесса: результат не зависит от того, когда Worker обработал событие (§28.3).
 *
 * Курс не меняется задним числом: новая версия не регистрируется, если уже есть ставки,
 * рассчитанные с settled_at не раньше её effective_from, — иначе две ставки с одним settledAt
 * получили бы разные курсы в зависимости от момента обработки. Регистрация и расчёт ставки
 * выстроены advisory-блокировкой: версия не появляется между выбором курса и COMMIT расчёта.
 *
 * ScoringModule подключают только Worker и тесты: у роли API нет INSERT в таблицу snapshots.
 */
@Injectable()
export class CurrencyRateSnapshotService implements OnModuleInit {
  readonly configured: ConfiguredRateSnapshot;
  private readonly configInfo: Gauge<'version'>;

  constructor(
    private readonly repository: CurrencyRateSnapshotsRepository,
    private readonly prisma: PrismaService,
    metrics: MetricsService,
    @Inject(appConfig.KEY) config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(CurrencyRateSnapshotService.name) private readonly logger: PinoLogger,
  ) {
    this.configured = {
      rateConfigVersion: rateConfigVersion(config.currencyRates, config.currencyRatesEffectiveFrom),
      effectiveFrom: config.currencyRatesEffectiveFrom,
      rates: config.currencyRates,
    };
    this.configInfo = rateConfigInfoGauge(metrics);
  }

  async onModuleInit(): Promise<void> {
    await this.registerConfiguredSnapshot();
  }

  /**
   * Регистрирует набор курсов конфигурации (§7.2, §28.2):
   * - версия уже есть — проверяет, что её строки совпадают с конфигурацией, и ничего не пишет;
   * - версии нет — создаёт её одной транзакцией, если effectiveFrom строго позже последней
   *   зарегистрированной версии и позже settled_at всех уже рассчитанных ставок, иначе
   *   отказывает в старте (RateSnapshotConfigError).
   *
   * Одновременный старт нескольких Worker: pg_advisory_xact_lock выстраивает регистрации
   * в очередь, уникальный индекс (rate_config_version, currency) не даёт задвоить версию.
   * Та же блокировка ждёт начатые расчёты ставок (они берут её разделяемо в findRate), поэтому
   * проверка рассчитанных ставок видит все, что успели записать до новой версии.
   */
  async registerConfiguredSnapshot(): Promise<SnapshotRegistration> {
    const registration = await this.withRetry(() =>
      this.prisma.$transaction((tx) => this.register(tx), {
        // READ COMMITTED: после ожидания блокировки запросы видят версию, созданную другим
        // Worker, и ставки расчётов, которых ждала блокировка (в REPEATABLE READ снимок данных
        // был бы взят до ожидания).
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: REGISTRATION_MAX_WAIT_MS,
        timeout: REGISTRATION_TIMEOUT_MS,
      }),
    );

    this.configInfo.reset();
    this.configInfo.set({ version: registration.rateConfigVersion }, 1);
    this.logger.info(
      {
        rateConfigVersion: registration.rateConfigVersion,
        rateEffectiveFrom: registration.effectiveFrom.toISOString(),
        currencies: [...this.configured.rates.keys()].sort(),
        created: registration.created,
        previousRateConfigVersion: registration.previousVersion,
      },
      registration.created
        ? 'Currency rate snapshot registered'
        : 'Currency rate snapshot is already registered',
    );
    return registration;
  }

  /**
   * Курс валюты по snapshot, действовавшему на settledAt (§28.3): версия — последняя с
   * effective_from <= settledAt, курс — строка этой версии. Fallback нет: нет версии —
   * RateSnapshotNotFoundError, в версии нет валюты — UnsupportedCurrencyError (обе permanent).
   * Поддержка валюты решается здесь, по истории, а не по текущей конфигурации Worker: событие,
   * отложенное до смены конфигурации, получает курс версии, действовавшей на его settledAt.
   *
   * Выполняется в транзакции settlement, чтобы курс и запись ставки опирались на одно
   * состояние базы. Разделяемая advisory-блокировка до COMMIT не даёт зарегистрировать новую
   * версию между выбором курса и записью ставки.
   */
  async findRate(tx: TransactionClient, currency: string, settledAt: Date): Promise<AppliedRate> {
    if (Number.isNaN(settledAt.getTime())) {
      throw new RangeError('settledAt must be a valid date');
    }
    await this.repository.lockForRateLookup(tx);
    const row = await this.repository.findEffectiveRate(tx, currency, settledAt);
    if (!row) {
      throw new RateSnapshotNotFoundError(currency, settledAt);
    }
    if (row.rateToUsd === null) {
      throw new UnsupportedCurrencyError(currency, {
        settledAt: settledAt.toISOString(),
        rateConfigVersion: row.rateConfigVersion,
      });
    }

    const rateToUsd = new Decimal(row.rateToUsd);
    if (currency === BASE_CURRENCY && !rateToUsd.eq(1)) {
      // CHECK в БД не даёт записать такой курс; сюда попадаем только при порче данных.
      throw new Error(
        `Currency rate snapshot ${row.rateConfigVersion} has USD rate ${row.rateToUsd}, expected 1`,
      );
    }
    return {
      rateToUsd: currency === BASE_CURRENCY ? new Decimal(1) : rateToUsd,
      rateConfigVersion: row.rateConfigVersion,
    };
  }

  private async register(tx: TransactionClient): Promise<SnapshotRegistration> {
    const { rateConfigVersion: version, effectiveFrom, rates } = this.configured;

    await this.repository.lockRegistration(tx);

    const existing = await this.repository.findVersion(tx, version);
    if (existing.length > 0) {
      assertMatchesConfiguration(this.configured, existing);
      return { rateConfigVersion: version, effectiveFrom, created: false, previousVersion: null };
    }

    const latest = await this.repository.findLatest(tx, effectiveFrom);
    if (latest && !latest.candidateIsLater) {
      throw new RateSnapshotConfigError(
        `CURRENCY_RATES_EFFECTIVE_FROM must be later than the latest registered snapshot: ` +
          `${effectiveFrom.toISOString()} is not after ${latest.effectiveFrom} ` +
          `(rate config version ${latest.rateConfigVersion}). Registered snapshots are immutable: ` +
          `to change CURRENCY_RATES_USD, set a later CURRENCY_RATES_EFFECTIVE_FROM.`,
      );
    }

    // Ставки с settled_at не раньше effectiveFrom уже рассчитаны по прежним версиям. Новая
    // версия охватила бы их задним числом: такие же события, обработанные после неё, получили
    // бы другой курс (§28.3). Блокировка выше дождалась начатых расчётов — их ставки видны.
    const settledSince = await this.repository.findSettledSince(tx, effectiveFrom);
    if (settledSince.count > 0) {
      throw new RateSnapshotConfigError(
        `CURRENCY_RATES_EFFECTIVE_FROM ${effectiveFrom.toISOString()} is not after bets that ` +
          `are already settled: ${settledSince.count} bet(s) settled at or after it, the latest ` +
          `at ${settledSince.latestSettledAt}. Rates are not changed retroactively: set ` +
          `CURRENCY_RATES_EFFECTIVE_FROM after the latest settled bet, for example a moment in ` +
          `the future.`,
      );
    }

    await this.repository.insertVersion(
      tx,
      version,
      effectiveFrom,
      [...rates.entries()].map(([currency, rate]) => ({ currency, rateToUsd: rate.toFixed() })),
    );

    return {
      rateConfigVersion: version,
      effectiveFrom,
      created: true,
      previousVersion: latest?.rateConfigVersion ?? null,
    };
  }

  /** Повтор регистрации при временной недоступности базы, конфликте транзакций или гонке вставки. */
  private async withRetry<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await work();
      } catch (error) {
        if (attempt >= REGISTRATION_MAX_ATTEMPTS || !isTransientRegistrationError(error)) {
          throw error;
        }
        const delayMs = backoffWithJitter(
          attempt,
          REGISTRATION_RETRY_BASE_MS,
          REGISTRATION_RETRY_MAX_MS,
        );
        this.logger.warn(
          { attempt, delayMs, ...describeError(error) },
          'Currency rate snapshot registration failed, retrying',
        );
        await sleep(delayMs);
      }
    }
  }
}

function isTransientRegistrationError(error: unknown): boolean {
  if (error instanceof RateSnapshotConfigError) {
    return false;
  }
  if (sqlStateOf(error) === UNIQUE_VIOLATION) {
    return true;
  }
  const kind = classifyDatabaseError(error);
  return kind === 'transaction-conflict' || kind === 'unavailable' || kind === 'timeout';
}

/**
 * Зарегистрированная версия обязана совпадать с конфигурацией: версия — хеш содержимого,
 * и расхождение означает правку опубликованного snapshot в обход приложения.
 */
function assertMatchesConfiguration(
  configured: ConfiguredRateSnapshot,
  rows: readonly SnapshotRateRow[],
): void {
  const problems: string[] = [];
  const expectedFrom = configured.effectiveFrom.getTime();
  const stored = new Map(rows.map((row) => [row.currency, row]));

  for (const [currency, rate] of configured.rates) {
    const row = stored.get(currency);
    if (!row) {
      problems.push(`${currency} is missing`);
    } else if (!new Decimal(row.rateToUsd).eq(rate)) {
      problems.push(`${currency} rate is ${row.rateToUsd}, configured ${rate.toFixed()}`);
    }
  }
  for (const row of rows) {
    if (!configured.rates.has(row.currency)) {
      problems.push(`${row.currency} is not configured`);
    }
    if (new Date(row.effectiveFrom).getTime() !== expectedFrom) {
      problems.push(`${row.currency} takes effect from ${row.effectiveFrom}`);
    }
  }

  if (problems.length > 0) {
    throw new RateSnapshotConfigError(
      `Registered currency rate snapshot ${configured.rateConfigVersion} does not match ` +
        `CURRENCY_RATES_USD and CURRENCY_RATES_EFFECTIVE_FROM: ${problems.join('; ')}. ` +
        `Registered snapshots must not be edited.`,
    );
  }
}

/** Gauge в registry экземпляра приложения; повторная регистрация имени — та же метрика. */
function rateConfigInfoGauge(metrics: MetricsService): Gauge<'version'> {
  const existing = metrics.registry.getSingleMetric<'version'>(RATE_CONFIG_INFO_METRIC);
  if (existing instanceof Gauge) {
    return existing;
  }
  return new Gauge({
    name: RATE_CONFIG_INFO_METRIC,
    help: 'Currency rate config version (CURRENCY_RATES_USD + CURRENCY_RATES_EFFECTIVE_FROM) registered by this process',
    labelNames: ['version'] as const,
    registers: [metrics.registry],
  });
}
