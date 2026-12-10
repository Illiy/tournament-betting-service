import type { PinoLogger } from 'nestjs-pino';

import { ErrorCode } from '../../../apps/api/src/common/exceptions/error-codes';
import { UnsupportedCurrencyError } from '../../../apps/api/src/common/exceptions/event-processing.exceptions';
import { loadAppConfig } from '../../../apps/api/src/config/configuration';
import type { PrismaService } from '../../../apps/api/src/infrastructure/database/prisma.service';
import type { TransactionClient } from '../../../apps/api/src/infrastructure/database/transaction-runner.service';
import { MetricsService } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import {
  CurrencyRateSnapshotService,
  RATE_CONFIG_INFO_METRIC,
} from '../../../apps/api/src/modules/scoring/currency-rate-snapshot.service';
import type {
  CurrencyRateSnapshotsRepository,
  LatestSnapshot,
  SettledSince,
  SnapshotRateRow,
} from '../../../apps/api/src/modules/scoring/currency-rate-snapshots.repository';
import { rateConfigVersion } from '../../../apps/api/src/modules/scoring/rate-config-version';
import {
  RateSnapshotConfigError,
  RateSnapshotNotFoundError,
} from '../../../apps/api/src/modules/scoring/rate-snapshot.errors';
import { UNIT_ENV } from '../../support/unit';

const RATES = 'USD:1,EUR:1.08,THB:0.031,BTC:95000';
const EFFECTIVE_FROM = '2026-06-01T00:00:00.000Z';
const tx = { name: 'transaction' } as unknown as TransactionClient;

function workerConfig(overrides: Record<string, string> = {}) {
  return loadAppConfig(
    {
      ...UNIT_ENV,
      CURRENCY_RATES_USD: RATES,
      CURRENCY_RATES_EFFECTIVE_FROM: EFFECTIVE_FROM,
      ...overrides,
    },
    'worker',
  );
}

/** Строки уже зарегистрированной версии — как их вернул бы PostgreSQL (NUMERIC(20,10)). */
function storedRows(
  rates: Array<[string, string]> = [
    ['BTC', '95000.0000000000'],
    ['EUR', '1.0800000000'],
    ['THB', '0.0310000000'],
    ['USD', '1.0000000000'],
  ],
  effectiveFrom = EFFECTIVE_FROM,
): SnapshotRateRow[] {
  return rates.map(([currency, rateToUsd]) => ({ currency, rateToUsd, effectiveFrom }));
}

/**
 * §6.6, §28: регистрация неизменяемого snapshot при старте и выбор курса по settledAt.
 * SQL проверяется integration-тестами (test/integration/rate-snapshots.spec.ts).
 */
describe('CurrencyRateSnapshotService', () => {
  let calls: string[];
  let repository: jest.Mocked<CurrencyRateSnapshotsRepository>;
  let prisma: { $transaction: jest.Mock };
  let metrics: MetricsService;
  let logger: { info: jest.Mock; warn: jest.Mock };

  function service(config = workerConfig()): CurrencyRateSnapshotService {
    return new CurrencyRateSnapshotService(
      repository,
      prisma as unknown as PrismaService,
      metrics,
      config,
      logger as unknown as PinoLogger,
    );
  }

  /** Мок, который запоминает порядок вызовов репозитория. */
  const track =
    <T>(name: string, result?: T) =>
    (..._args: unknown[]) => {
      calls.push(name);
      return Promise.resolve(result as T);
    };

  beforeEach(() => {
    calls = [];
    repository = {
      lockRegistration: jest.fn(track('lock')),
      findVersion: jest.fn(track<SnapshotRateRow[]>('findVersion', [])),
      findLatest: jest.fn(track<LatestSnapshot | null>('findLatest', null)),
      insertVersion: jest.fn(track('insertVersion')),
      findSettledSince: jest.fn(
        track<SettledSince>('findSettledSince', { count: 0, latestSettledAt: null }),
      ),
      lockForRateLookup: jest.fn(track('lockForRateLookup')),
      findEffectiveRate: jest.fn(track('findEffectiveRate', null)),
    } as unknown as jest.Mocked<CurrencyRateSnapshotsRepository>;
    prisma = {
      $transaction: jest.fn((work: (client: TransactionClient) => Promise<unknown>) => work(tx)),
    };
    metrics = new MetricsService();
    logger = { info: jest.fn(), warn: jest.fn() };
  });

  describe('configured version', () => {
    it('is the sha256 of the canonical rates and CURRENCY_RATES_EFFECTIVE_FROM', () => {
      const config = workerConfig();
      expect(service(config).configured).toEqual({
        rateConfigVersion: rateConfigVersion(config.currencyRates, new Date(EFFECTIVE_FROM)),
        effectiveFrom: new Date(EFFECTIVE_FROM),
        rates: config.currencyRates,
      });
      expect(service(config).configured.rateConfigVersion).toMatch(/^[0-9a-f]{64}$/);
    });

    it('is the same for the same rates listed in another order', () => {
      const reordered = workerConfig({
        CURRENCY_RATES_USD: 'BTC:95000.000,THB:0.031,EUR:1.080,USD:1',
      });
      expect(service(reordered).configured.rateConfigVersion).toBe(
        service().configured.rateConfigVersion,
      );
    });
  });

  describe('registerConfiguredSnapshot', () => {
    it('registers the first version in one READ COMMITTED transaction under the advisory lock', async () => {
      const snapshots = service();

      await expect(snapshots.registerConfiguredSnapshot()).resolves.toEqual({
        rateConfigVersion: snapshots.configured.rateConfigVersion,
        effectiveFrom: new Date(EFFECTIVE_FROM),
        created: true,
        previousVersion: null,
      });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction.mock.calls[0]?.[1]).toMatchObject({
        isolationLevel: 'ReadCommitted',
      });
      expect(calls).toEqual([
        'lock',
        'findVersion',
        'findLatest',
        'findSettledSince',
        'insertVersion',
      ]);
      expect(repository.insertVersion).toHaveBeenCalledWith(
        tx,
        snapshots.configured.rateConfigVersion,
        new Date(EFFECTIVE_FROM),
        [
          { currency: 'USD', rateToUsd: '1' },
          { currency: 'EUR', rateToUsd: '1.08' },
          { currency: 'THB', rateToUsd: '0.031' },
          { currency: 'BTC', rateToUsd: '95000' },
        ],
      );
    });

    it('writes nothing when the configured version is already registered', async () => {
      repository.findVersion.mockResolvedValue(storedRows());

      await expect(service().registerConfiguredSnapshot()).resolves.toMatchObject({
        created: false,
        previousVersion: null,
      });
      expect(repository.findLatest).not.toHaveBeenCalled();
      expect(repository.insertVersion).not.toHaveBeenCalled();
    });

    it.each([
      [
        'a changed rate',
        storedRows([
          ['BTC', '95000.0000000000'],
          ['EUR', '1.0900000000'],
          ['THB', '0.0310000000'],
          ['USD', '1.0000000000'],
        ]),
        'EUR rate is 1.0900000000, configured 1.08',
      ],
      [
        'a missing currency',
        storedRows([
          ['BTC', '95000.0000000000'],
          ['EUR', '1.0800000000'],
          ['USD', '1.0000000000'],
        ]),
        'THB is missing',
      ],
      [
        'an extra currency',
        [
          ...storedRows(),
          { currency: 'GBP', rateToUsd: '1.2700000000', effectiveFrom: EFFECTIVE_FROM },
        ],
        'GBP is not configured',
      ],
      [
        'a different effective time',
        storedRows(undefined, '2026-06-02T00:00:00.000Z'),
        'takes effect from 2026-06-02T00:00:00.000Z',
      ],
    ])('refuses to start when the registered version has %s', async (_, rows, problem) => {
      repository.findVersion.mockResolvedValue(rows);

      const failure = service().registerConfiguredSnapshot();
      await expect(failure).rejects.toBeInstanceOf(RateSnapshotConfigError);
      await expect(failure).rejects.toThrow(problem);
      expect(repository.insertVersion).not.toHaveBeenCalled();
    });

    it.each([
      ['earlier than', '2026-05-01T00:00:00.000Z'],
      ['equal to', EFFECTIVE_FROM],
    ])(
      'refuses a new version whose effective time is %s the latest registered one',
      async (_, latestFrom) => {
        repository.findLatest.mockResolvedValue({
          rateConfigVersion: 'a'.repeat(64),
          effectiveFrom: latestFrom,
          candidateIsLater: false,
        });

        const failure = service().registerConfiguredSnapshot();
        await expect(failure).rejects.toBeInstanceOf(RateSnapshotConfigError);
        await expect(failure).rejects.toThrow(
          `CURRENCY_RATES_EFFECTIVE_FROM must be later than the latest registered snapshot: ` +
            `${EFFECTIVE_FROM} is not after ${latestFrom}`,
        );
        expect(repository.findLatest).toHaveBeenCalledWith(tx, new Date(EFFECTIVE_FROM));
        expect(repository.insertVersion).not.toHaveBeenCalled();
        // Ошибка конфигурации не повторяется: повтор дал бы тот же результат.
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      },
    );

    it('adds a later version and keeps the previous one', async () => {
      const previous = 'b'.repeat(64);
      repository.findLatest.mockImplementation(
        track<LatestSnapshot>('findLatest', {
          rateConfigVersion: previous,
          effectiveFrom: '2026-01-01T00:00:00.000Z',
          candidateIsLater: true,
        }),
      );

      await expect(service().registerConfiguredSnapshot()).resolves.toMatchObject({
        created: true,
        previousVersion: previous,
      });
      expect(calls).toEqual([
        'lock',
        'findVersion',
        'findLatest',
        'findSettledSince',
        'insertVersion',
      ]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('refuses a version that would take effect before bets that are already settled', async () => {
      repository.findLatest.mockResolvedValue({
        rateConfigVersion: 'b'.repeat(64),
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        candidateIsLater: true,
      });
      repository.findSettledSince.mockResolvedValue({
        count: 3,
        latestSettledAt: '2026-06-02T08:00:00.000Z',
      });

      const failure = service().registerConfiguredSnapshot();

      await expect(failure).rejects.toBeInstanceOf(RateSnapshotConfigError);
      await expect(failure).rejects.toThrow(
        `CURRENCY_RATES_EFFECTIVE_FROM ${EFFECTIVE_FROM} is not after bets that are already ` +
          'settled: 3 bet(s) settled at or after it, the latest at 2026-06-02T08:00:00.000Z.',
      );
      expect(repository.findSettledSince).toHaveBeenCalledWith(tx, new Date(EFFECTIVE_FROM));
      expect(repository.insertVersion).not.toHaveBeenCalled();
      // Отказ конфигурации не повторяется: Worker не стартует с этими курсами.
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('checks settled bets even for the first version', async () => {
      repository.findSettledSince.mockResolvedValue({
        count: 1,
        latestSettledAt: '2026-06-02T08:00:00.000Z',
      });

      await expect(service().registerConfiguredSnapshot()).rejects.toBeInstanceOf(
        RateSnapshotConfigError,
      );
      expect(repository.insertVersion).not.toHaveBeenCalled();
    });

    it('logs and exposes the registered version', async () => {
      const snapshots = service();
      await snapshots.registerConfiguredSnapshot();

      expect(logger.info).toHaveBeenCalledWith(
        {
          rateConfigVersion: snapshots.configured.rateConfigVersion,
          rateEffectiveFrom: EFFECTIVE_FROM,
          currencies: ['BTC', 'EUR', 'THB', 'USD'],
          created: true,
          previousRateConfigVersion: null,
        },
        'Currency rate snapshot registered',
      );
      const metric = await metrics.registry.getSingleMetricAsString(RATE_CONFIG_INFO_METRIC);
      expect(metric).toContain(
        `${RATE_CONFIG_INFO_METRIC}{version="${snapshots.configured.rateConfigVersion}"} 1`,
      );
    });

    it('keeps one info series per process', async () => {
      const snapshots = service();
      await snapshots.registerConfiguredSnapshot();
      await service(
        workerConfig({ CURRENCY_RATES_EFFECTIVE_FROM: '2026-07-01T00:00:00.000Z' }),
      ).registerConfiguredSnapshot();

      const metric = await metrics.registry.getSingleMetricAsString(RATE_CONFIG_INFO_METRIC);
      expect(
        metric.split('\n').filter((line) => line.startsWith(`${RATE_CONFIG_INFO_METRIC}{`)),
      ).toHaveLength(1);
    });

    it.each([
      ['a deadlock', { code: '40P01' }],
      ['a concurrent insert of the same version', { code: '23505' }],
      [
        'an unreachable database',
        Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      ],
    ])('retries the whole registration after %s', async (_, failure) => {
      prisma.$transaction
        .mockRejectedValueOnce(failure)
        .mockImplementation((work: (client: TransactionClient) => Promise<unknown>) => work(tx));

      await expect(service().registerConfiguredSnapshot()).resolves.toMatchObject({
        created: true,
      });
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    });

    it('gives up after a bounded number of attempts', async () => {
      prisma.$transaction.mockRejectedValue({ code: '40P01' });

      await expect(service().registerConfiguredSnapshot()).rejects.toEqual({ code: '40P01' });
      expect(prisma.$transaction).toHaveBeenCalledTimes(5);
    }, 20_000);

    it('runs on module init', async () => {
      await service().onModuleInit();
      expect(repository.insertVersion).toHaveBeenCalledTimes(1);
    });
  });

  describe('findRate', () => {
    const settledAt = new Date('2026-07-15T12:00:00.000Z');

    it('returns the rate and version effective at settledAt, in the caller transaction', async () => {
      repository.findEffectiveRate.mockResolvedValue({
        rateConfigVersion: 'c'.repeat(64),
        rateToUsd: '1.0800000000',
      });

      const applied = await service().findRate(tx, 'EUR', settledAt);

      expect(repository.findEffectiveRate).toHaveBeenCalledWith(tx, 'EUR', settledAt);
      expect(applied.rateConfigVersion).toBe('c'.repeat(64));
      expect(applied.rateToUsd.toFixed()).toBe('1.08');
      expect(applied.rateToUsd.eq('1.08')).toBe(true);
    });

    it('returns exactly 1 for USD', async () => {
      repository.findEffectiveRate.mockResolvedValue({
        rateConfigVersion: 'c'.repeat(64),
        rateToUsd: '1.0000000000',
      });

      const applied = await service().findRate(tx, 'USD', settledAt);
      expect(applied.rateToUsd.toFixed()).toBe('1');
    });

    it('fails on a corrupted USD rate instead of using it', async () => {
      repository.findEffectiveRate.mockResolvedValue({
        rateConfigVersion: 'c'.repeat(64),
        rateToUsd: '1.0100000000',
      });
      await expect(service().findRate(tx, 'USD', settledAt)).rejects.toThrow('expected 1');
    });

    it('has no fallback when no snapshot is effective at settledAt (§28.3)', async () => {
      const failure = service().findRate(tx, 'EUR', settledAt);

      await expect(failure).rejects.toBeInstanceOf(RateSnapshotNotFoundError);
      await expect(failure).rejects.toMatchObject({
        code: ErrorCode.RATE_SNAPSHOT_NOT_FOUND,
        category: 'permanent',
        details: {
          currency: 'EUR',
          settledAt: '2026-07-15T12:00:00.000Z',
          rateConfigVersion: null,
        },
      });
    });

    it('has no fallback when the effective snapshot has no rate for the currency', async () => {
      repository.findEffectiveRate.mockResolvedValue({
        rateConfigVersion: 'c'.repeat(64),
        rateToUsd: null,
      });

      const failure = service().findRate(tx, 'GBP', settledAt);

      await expect(failure).rejects.toBeInstanceOf(UnsupportedCurrencyError);
      await expect(failure).rejects.toMatchObject({
        code: ErrorCode.UNSUPPORTED_CURRENCY,
        category: 'permanent',
        message: 'Currency "GBP" has no rate in the snapshot effective at settledAt',
        details: {
          currency: 'GBP',
          settledAt: '2026-07-15T12:00:00.000Z',
          rateConfigVersion: 'c'.repeat(64),
        },
      });
    });

    it('takes the shared rate lock before reading the snapshot', async () => {
      repository.findEffectiveRate.mockImplementation(
        track('findEffectiveRate', { rateConfigVersion: 'c'.repeat(64), rateToUsd: '1.08' }),
      );

      await service().findRate(tx, 'EUR', settledAt);

      expect(repository.lockForRateLookup).toHaveBeenCalledWith(tx);
      expect(calls).toEqual(['lockForRateLookup', 'findEffectiveRate']);
    });

    it('does not read the configured rates', async () => {
      repository.findEffectiveRate.mockResolvedValue({
        rateConfigVersion: 'c'.repeat(64),
        rateToUsd: '2.0000000000',
      });
      // В конфигурации EUR = 1.08, в snapshot на settledAt — 2: применяется snapshot.
      const applied = await service().findRate(tx, 'EUR', settledAt);
      expect(applied.rateToUsd.toFixed()).toBe('2');
    });

    it('rejects an invalid settledAt', async () => {
      await expect(service().findRate(tx, 'EUR', new Date('not a date'))).rejects.toThrow(
        'settledAt must be a valid date',
      );
      expect(repository.findEffectiveRate).not.toHaveBeenCalled();
    });
  });
});
