import { randomBytes } from 'node:crypto';
import type { PinoLogger } from 'nestjs-pino';
import { Client } from 'pg';

import { ErrorCode } from '../../apps/api/src/common/exceptions/error-codes';
import { loadAppConfig } from '../../apps/api/src/config/configuration';
import type { PrismaService } from '../../apps/api/src/infrastructure/database/prisma.service';
import { MetricsService } from '../../apps/api/src/infrastructure/metrics/metrics.service';
import {
  type AppliedRate,
  CurrencyRateSnapshotService,
  RATE_CONFIG_INFO_METRIC,
} from '../../apps/api/src/modules/scoring/currency-rate-snapshot.service';
import { CurrencyRateSnapshotsRepository } from '../../apps/api/src/modules/scoring/currency-rate-snapshots.repository';
import { rateConfigVersion } from '../../apps/api/src/modules/scoring/rate-config-version';
import {
  RateSnapshotConfigError,
  RateSnapshotNotFoundError,
} from '../../apps/api/src/modules/scoring/rate-snapshot.errors';
import {
  createIntegrationContext,
  failureOf,
  type IntegrationContext,
  withIntegrationContext,
} from '../support/integration';

/** SQLSTATE «insufficient_privilege». */
const INSUFFICIENT_PRIVILEGE = '42501';

/** Роли процессов из миграции v1.4 (§31.4). */
const WORKER_ACCESS_ROLE = 'tournament_worker_access';
const API_ACCESS_ROLE = 'tournament_api_access';

/** Версия курсов из .env.test: её регистрирует любой контекст при старте. */
const DEFAULT_EFFECTIVE_FROM = '2020-01-01T00:00:00.000Z';

/** Следующая версия: EUR подорожал, THB убран; действует с 1 июня 2026. */
const V2 = {
  CURRENCY_RATES_USD: 'USD:1,EUR:1.10,BTC:96000',
  CURRENCY_SCALES: 'USD:2,EUR:2,BTC:8',
  CURRENCY_RATES_EFFECTIVE_FROM: '2026-06-01T00:00:00.000Z',
};

interface SnapshotRow {
  version: string;
  currency: string;
  rate: string;
  effectiveFrom: string;
}

function withCredentials(url: string, user: string, password: string): string {
  const parsed = new URL(url);
  parsed.username = user;
  parsed.password = password;
  return parsed.toString();
}

function silentLogger(): PinoLogger & { warn: jest.Mock; info: jest.Mock } {
  return { info: jest.fn(), warn: jest.fn() } as unknown as PinoLogger & {
    warn: jest.Mock;
    info: jest.Mock;
  };
}

/** Тот же сервис, что в Worker, но с другой конфигурацией курсов — как Worker после deploy. */
function workerWith(
  prisma: PrismaService,
  env: Record<string, string> = {},
): CurrencyRateSnapshotService {
  return new CurrencyRateSnapshotService(
    new CurrencyRateSnapshotsRepository(),
    prisma,
    new MetricsService(),
    loadAppConfig({ ...process.env, ...env }, 'worker'),
    silentLogger(),
  );
}

/**
 * §6.6, §7.2, §28: неизменяемые snapshots курсов в PostgreSQL. Worker регистрирует версию из
 * конфигурации при старте, курс ставки выбирается по settledAt из истории версий.
 *
 * Каждый тест начинает с пустой таблицы snapshots. После файла в таблице остаётся только
 * версия из .env.test — как после старта любого тестового контекста (resetDatabase snapshots
 * не трогает).
 */
describe('Currency rate snapshots', () => {
  let ctx: IntegrationContext;

  async function truncateSnapshots(): Promise<void> {
    await ctx.prisma.$executeRawUnsafe('TRUNCATE TABLE currency_rate_snapshots');
  }

  async function snapshotRows(version?: string): Promise<SnapshotRow[]> {
    return ctx.prisma.$queryRaw<SnapshotRow[]>`
      SELECT
        rate_config_version AS version,
        currency,
        rate_to_usd::text AS rate,
        to_char(effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "effectiveFrom"
      FROM currency_rate_snapshots
      WHERE ${version ?? null}::text IS NULL OR rate_config_version = ${version ?? null}::text
      ORDER BY effective_from, currency
    `;
  }

  /** Курс, как его выбирает settlement: в транзакции, по settledAt. */
  async function rateAt(
    service: CurrencyRateSnapshotService,
    currency: string,
    settledAt: string,
  ): Promise<{ rate: string; version: string }> {
    const applied: AppliedRate = await ctx.prisma.$transaction((tx) =>
      service.findRate(tx, currency, new Date(settledAt)),
    );
    return { rate: applied.rateToUsd.toFixed(), version: applied.rateConfigVersion };
  }

  beforeAll(async () => {
    ctx = await createIntegrationContext();
  });

  afterAll(async () => {
    // Версии с другими курсами не должны достаться следующим файлам.
    await truncateSnapshots();
    await workerWith(ctx.prisma).registerConfiguredSnapshot();
    await ctx.close();
  });

  beforeEach(async () => {
    await truncateSnapshots();
  });

  describe('registration at Worker start', () => {
    it('registers the configured rates as one version with one effective time', async () => {
      await withIntegrationContext({}, async (worker) => {
        const service = worker.get(CurrencyRateSnapshotService);
        const config = loadAppConfig(process.env, 'worker');
        const version = rateConfigVersion(config.currencyRates, config.currencyRatesEffectiveFrom);

        expect(service.configured.rateConfigVersion).toBe(version);
        expect(version).toMatch(/^[0-9a-f]{64}$/);
        expect(await snapshotRows()).toEqual([
          {
            version,
            currency: 'BTC',
            rate: '95000.0000000000',
            effectiveFrom: DEFAULT_EFFECTIVE_FROM,
          },
          { version, currency: 'EUR', rate: '1.0800000000', effectiveFrom: DEFAULT_EFFECTIVE_FROM },
          { version, currency: 'THB', rate: '0.0310000000', effectiveFrom: DEFAULT_EFFECTIVE_FROM },
          { version, currency: 'USD', rate: '1.0000000000', effectiveFrom: DEFAULT_EFFECTIVE_FROM },
        ]);

        // Версия видна в метриках процесса (§28.2).
        const metric = await worker
          .get(MetricsService)
          .registry.getSingleMetricAsString(RATE_CONFIG_INFO_METRIC);
        expect(metric).toContain(`${RATE_CONFIG_INFO_METRIC}{version="${version}"} 1`);
      });
    });

    it('adds no rows when a Worker restarts with the same configuration', async () => {
      const first = await workerWith(ctx.prisma).registerConfiguredSnapshot();
      const rows = await snapshotRows();

      await expect(workerWith(ctx.prisma).registerConfiguredSnapshot()).resolves.toMatchObject({
        rateConfigVersion: first.rateConfigVersion,
        created: false,
      });
      // Те же курсы в другом порядке и записи — та же версия.
      await expect(
        workerWith(ctx.prisma, {
          CURRENCY_RATES_USD: 'BTC:95000.00,THB:0.0310,EUR:1.080,USD:1',
        }).registerConfiguredSnapshot(),
      ).resolves.toMatchObject({ rateConfigVersion: first.rateConfigVersion, created: false });
      expect(await snapshotRows()).toEqual(rows);
    });

    it('registers changed rates with a later effective time as a new version and keeps the old one', async () => {
      const v1 = await workerWith(ctx.prisma).registerConfiguredSnapshot();
      const v1Rows = await snapshotRows(v1.rateConfigVersion);

      const v2 = await workerWith(ctx.prisma, V2).registerConfiguredSnapshot();

      expect(v2).toMatchObject({ created: true, previousVersion: v1.rateConfigVersion });
      expect(v2.rateConfigVersion).not.toBe(v1.rateConfigVersion);
      expect(await snapshotRows(v1.rateConfigVersion)).toEqual(v1Rows);
      expect(await snapshotRows(v2.rateConfigVersion)).toEqual([
        {
          version: v2.rateConfigVersion,
          currency: 'BTC',
          rate: '96000.0000000000',
          effectiveFrom: V2.CURRENCY_RATES_EFFECTIVE_FROM,
        },
        {
          version: v2.rateConfigVersion,
          currency: 'EUR',
          rate: '1.1000000000',
          effectiveFrom: V2.CURRENCY_RATES_EFFECTIVE_FROM,
        },
        {
          version: v2.rateConfigVersion,
          currency: 'USD',
          rate: '1.0000000000',
          effectiveFrom: V2.CURRENCY_RATES_EFFECTIVE_FROM,
        },
      ]);
    });

    it.each([
      ['earlier than', '2026-05-31T23:59:59.999Z'],
      ['equal to', V2.CURRENCY_RATES_EFFECTIVE_FROM],
    ])(
      'refuses to start with new rates that take effect %s the latest version',
      async (_, effectiveFrom) => {
        await workerWith(ctx.prisma).registerConfiguredSnapshot();
        await workerWith(ctx.prisma, V2).registerConfiguredSnapshot();
        const rows = await snapshotRows();

        const failure = await failureOf(
          workerWith(ctx.prisma, {
            ...V2,
            CURRENCY_RATES_USD: 'USD:1,EUR:1.20,BTC:96000',
            CURRENCY_RATES_EFFECTIVE_FROM: effectiveFrom,
          }).registerConfiguredSnapshot(),
        );

        expect(failure).toBeInstanceOf(RateSnapshotConfigError);
        expect((failure as Error).message).toContain(
          'CURRENCY_RATES_EFFECTIVE_FROM must be later than the latest registered snapshot',
        );
        expect(await snapshotRows()).toEqual(rows);
      },
    );

    it('lets a Worker with an already registered older version start', async () => {
      const v1 = await workerWith(ctx.prisma).registerConfiguredSnapshot();
      await workerWith(ctx.prisma, V2).registerConfiguredSnapshot();

      await expect(workerWith(ctx.prisma).registerConfiguredSnapshot()).resolves.toMatchObject({
        rateConfigVersion: v1.rateConfigVersion,
        created: false,
      });
    });

    it('refuses to start when a registered version was edited in the database', async () => {
      const v1 = await workerWith(ctx.prisma).registerConfiguredSnapshot();
      // Владелец схемы может изменить строку в обход приложения; Worker такого права не имеет.
      await ctx.prisma.$executeRaw`
        UPDATE currency_rate_snapshots SET rate_to_usd = 1.09
        WHERE rate_config_version = ${v1.rateConfigVersion} AND currency = 'EUR'`;

      const failure = await failureOf(workerWith(ctx.prisma).registerConfiguredSnapshot());
      expect(failure).toBeInstanceOf(RateSnapshotConfigError);
      expect((failure as Error).message).toContain('EUR rate is 1.0900000000, configured 1.08');
    });

    it('registers one version when several Workers start at the same time', async () => {
      await withIntegrationContext({}, async (other) => {
        const starts = [ctx.prisma, other.prisma, ctx.prisma, other.prisma, ctx.prisma].map(
          (prisma) => workerWith(prisma, V2).registerConfiguredSnapshot(),
        );
        const results = await Promise.all(starts);

        expect(results.filter((result) => result.created)).toHaveLength(1);
        expect(new Set(results.map((result) => result.rateConfigVersion)).size).toBe(1);
        const [version] = results.map((result) => result.rateConfigVersion);
        expect(await snapshotRows(version)).toHaveLength(3);
      });
    });
  });

  describe('rate selection by settledAt (§28.3)', () => {
    let v1: string;
    let v2: string;

    beforeEach(async () => {
      v1 = (await workerWith(ctx.prisma).registerConfiguredSnapshot()).rateConfigVersion;
      v2 = (await workerWith(ctx.prisma, V2).registerConfiguredSnapshot()).rateConfigVersion;
    });

    it.each([
      ['EUR', '2020-01-01T00:00:00.000Z', '1.08', 'v1'],
      ['EUR', '2026-05-31T23:59:59.999Z', '1.08', 'v1'],
      ['EUR', '2026-06-01T00:00:00.000Z', '1.1', 'v2'],
      ['EUR', '2030-01-01T00:00:00.000Z', '1.1', 'v2'],
      ['BTC', '2026-05-31T23:59:59.999Z', '95000', 'v1'],
      ['BTC', '2026-06-01T00:00:00.000Z', '96000', 'v2'],
      ['THB', '2026-05-31T23:59:59.999Z', '0.031', 'v1'],
      ['USD', '2026-05-31T23:59:59.999Z', '1', 'v1'],
      ['USD', '2026-06-01T00:00:00.000Z', '1', 'v2'],
    ])('%s settled at %s uses rate %s of %s', async (currency, settledAt, rate, expected) => {
      await expect(rateAt(workerWith(ctx.prisma), currency, settledAt)).resolves.toEqual({
        rate,
        version: expected === 'v1' ? v1 : v2,
      });
    });

    it('does not depend on the rates configured in the Worker processing the event', async () => {
      // Задержанное событие после смены курсов: Worker с конфигурацией v2 рассчитывает его
      // по v1, а Worker со старой конфигурацией новое событие — по v2.
      await expect(
        rateAt(workerWith(ctx.prisma, V2), 'EUR', '2026-05-15T10:00:00.000Z'),
      ).resolves.toEqual({ rate: '1.08', version: v1 });
      await expect(
        rateAt(workerWith(ctx.prisma), 'EUR', '2026-06-15T10:00:00.000Z'),
      ).resolves.toEqual({ rate: '1.1', version: v2 });
    });

    it('fails with RATE_SNAPSHOT_NOT_FOUND when settledAt is before the first version', async () => {
      const failure = await failureOf(
        rateAt(workerWith(ctx.prisma), 'EUR', '2019-12-31T23:59:59.999Z'),
      );

      expect(failure).toBeInstanceOf(RateSnapshotNotFoundError);
      expect(failure).toMatchObject({
        code: ErrorCode.RATE_SNAPSHOT_NOT_FOUND,
        category: 'permanent',
        details: {
          currency: 'EUR',
          settledAt: '2019-12-31T23:59:59.999Z',
          rateConfigVersion: null,
        },
      });
    });

    it('fails with RATE_SNAPSHOT_NOT_FOUND when the effective version has no such currency', async () => {
      // THB есть в v1, но не в v2: курс старой версии не подставляется.
      await expect(
        rateAt(workerWith(ctx.prisma), 'THB', '2026-06-01T00:00:00.000Z'),
      ).rejects.toMatchObject({
        code: ErrorCode.RATE_SNAPSHOT_NOT_FOUND,
        category: 'permanent',
        details: { currency: 'THB', rateConfigVersion: v2 },
      });
      await expect(
        rateAt(workerWith(ctx.prisma), 'GBP', '2026-05-01T00:00:00.000Z'),
      ).rejects.toMatchObject({
        code: ErrorCode.RATE_SNAPSHOT_NOT_FOUND,
        details: { currency: 'GBP', rateConfigVersion: v1 },
      });
    });

    it('keeps the selected rate exact after the round trip through NUMERIC(20,10)', async () => {
      await workerWith(ctx.prisma, {
        CURRENCY_RATES_USD: 'USD:1,XAU:2650.1234567891',
        CURRENCY_SCALES: 'USD:2,XAU:8',
        CURRENCY_RATES_EFFECTIVE_FROM: '2027-01-01T00:00:00.000Z',
      }).registerConfiguredSnapshot();

      await expect(
        rateAt(workerWith(ctx.prisma), 'XAU', '2027-01-01T00:00:00.000Z'),
      ).resolves.toMatchObject({ rate: '2650.1234567891' });
    });
  });

  describe('database privileges (§31.4)', () => {
    const url = process.env.DATABASE_URL ?? '';
    // Имена и пароль одноразовые: роли общие для кластера тестовой базы.
    const suffix = randomBytes(4).toString('hex');
    const workerLogin = `tournament_worker_test_${suffix}`;
    const apiLogin = `tournament_api_test_${suffix}`;
    const password = randomBytes(16).toString('hex');
    let workerSession: Client;
    let apiSession: Client;

    beforeAll(async () => {
      await ctx.prisma.$executeRawUnsafe(
        `CREATE ROLE ${workerLogin} LOGIN PASSWORD '${password}' IN ROLE ${WORKER_ACCESS_ROLE}`,
      );
      await ctx.prisma.$executeRawUnsafe(
        `CREATE ROLE ${apiLogin} LOGIN PASSWORD '${password}' IN ROLE ${API_ACCESS_ROLE}`,
      );
      workerSession = new Client({
        connectionString: withCredentials(url, workerLogin, password),
      });
      apiSession = new Client({ connectionString: withCredentials(url, apiLogin, password) });
      await workerSession.connect();
      await apiSession.connect();
    });

    afterAll(async () => {
      await workerSession?.end();
      await apiSession?.end();
      await ctx.prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS ${workerLogin}`);
      await ctx.prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS ${apiLogin}`);
    });

    it('lets the Worker role register a snapshot and read rates', async () => {
      await withIntegrationContext(
        { env: { DATABASE_URL: withCredentials(url, workerLogin, password) } },
        async (worker) => {
          // Регистрация при старте прошла под ролью Worker (INSERT).
          const service = worker.get(CurrencyRateSnapshotService);
          expect(await snapshotRows(service.configured.rateConfigVersion)).toHaveLength(4);

          const applied = await worker.prisma.$transaction((tx) =>
            service.findRate(tx, 'EUR', new Date('2026-01-01T00:00:00.000Z')),
          );
          expect(applied.rateToUsd.toFixed()).toBe('1.08');
        },
      );
    });

    it.each([
      [
        'update a snapshot',
        `UPDATE currency_rate_snapshots SET rate_to_usd = 2 WHERE currency = 'EUR'`,
      ],
      ['delete a snapshot', 'DELETE FROM currency_rate_snapshots'],
      ['truncate the snapshots', 'TRUNCATE currency_rate_snapshots'],
    ])('does not let the Worker role %s', async (_, statement) => {
      await workerWith(ctx.prisma).registerConfiguredSnapshot();

      await expect(workerSession.query(statement)).rejects.toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
      });
      expect(await snapshotRows()).toHaveLength(4);
    });

    it('lets the API role only read snapshots', async () => {
      await workerWith(ctx.prisma).registerConfiguredSnapshot();

      await expect(
        apiSession.query('SELECT count(*)::int AS count FROM currency_rate_snapshots'),
      ).resolves.toMatchObject({ rows: [{ count: 4 }] });
      await expect(
        apiSession.query(
          `INSERT INTO currency_rate_snapshots (rate_config_version, currency, rate_to_usd, effective_from)
           VALUES ('intruder', 'EUR', 2, NOW())`,
        ),
      ).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    });
  });
});
