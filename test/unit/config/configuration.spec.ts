import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadAppConfig } from '../../../apps/api/src/config/configuration';

/** Секрет только для unit-тестов: не короче 32 символов, как требует API (§23.14). */
const JWT_SECRET = 'unit-test-only-secret-0123456789abcdef';

const REQUIRED = {
  DATABASE_URL: 'postgresql://bets:secret@localhost:5432/bets',
  RABBITMQ_URL: 'amqp://bets:secret@localhost:5672',
  CURRENCY_RATES_USD: 'USD:1,EUR:1.08,THB:0.031,BTC:95000',
  JWT_SECRET,
};

/** §14.4, §16, §23.14, §28.2: проверка переменных окружения при старте (@nestjs/config + Joi). */
describe('loadAppConfig', () => {
  it('applies defaults for optional settings', () => {
    const config = loadAppConfig({ ...REQUIRED });

    expect(config).toMatchObject({
      nodeEnv: 'development',
      serviceName: 'tournament-betting',
      port: 3000,
      metricsPort: 9464,
      logLevel: 'info',
      shutdownTimeoutMs: 15000,
      swaggerEnabled: true,
      database: {
        url: REQUIRED.DATABASE_URL,
        poolMax: 20,
        apiPoolMax: 10,
        lockTimeoutMs: 5000,
        statementTimeoutMs: 10000,
        transactionMaxRetries: 3,
      },
      rabbitmq: {
        url: REQUIRED.RABBITMQ_URL,
        prefetch: 1,
        retryDelaysMs: [5000, 30000, 120000],
        managementUrl: undefined,
      },
      currencyRatesEffectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      worker: { port: 3002, metricsPort: 9465, diagnosticsRetentionHours: 72 },
      auth: {
        jwtIssuer: 'tournament-betting',
        jwtAudience: 'tournament-betting-api',
        jwtAccessTtlSeconds: 900,
        jwtAlgorithm: 'HS256',
        jwtSecret: JWT_SECRET,
        refreshTokenTtlDays: 14,
        cookieName: 'refresh_token',
        cookieSecure: true,
        cookieSameSite: 'lax',
        rateLimitTtlSeconds: 60,
        rateLimitMaxAttempts: 10,
        loginMaxFailures: 5,
        loginLockoutSeconds: 900,
      },
      http: {
        corsOrigins: ['http://localhost:5173', 'http://localhost:5174'],
        bodyLimit: '100kb',
      },
      devTools: { enabled: true, batchMax: 100 },
      leaderboard: { requirePlayerHeader: false },
    });
    expect([...config.currencyRates.keys()]).toEqual(['USD', 'EUR', 'THB', 'BTC']);
    expect([...config.currencyScales.entries()]).toEqual([
      ['USD', 2],
      ['EUR', 2],
      ['THB', 2],
      ['BTC', 8],
    ]);
  });

  it('converts numeric strings from the environment', () => {
    const config = loadAppConfig({
      ...REQUIRED,
      PORT: '8080',
      DATABASE_POOL_MAX: '100',
      DATABASE_API_POOL_MAX: '4',
      DATABASE_LOCK_TIMEOUT_MS: '0',
      DATABASE_STATEMENT_TIMEOUT_MS: '30000',
      RABBITMQ_PREFETCH: '1',
      RABBITMQ_RETRY_DELAYS_MS: '300,600,900',
      WORKER_PORT: '4002',
      EVENT_DIAGNOSTICS_RETENTION_HOURS: '24',
    });

    expect(config.port).toBe(8080);
    expect(config.database.poolMax).toBe(100);
    expect(config.database.apiPoolMax).toBe(4);
    expect(config.database.lockTimeoutMs).toBe(0);
    expect(config.database.statementTimeoutMs).toBe(30000);
    expect(config.rabbitmq.prefetch).toBe(1);
    // Число задержек — максимум повторов до DLQ (§29.1).
    expect(config.rabbitmq.retryDelaysMs).toEqual([300, 600, 900]);
    expect(config.worker.port).toBe(4002);
    expect(config.worker.diagnosticsRetentionHours).toBe(24);
  });

  it.each([
    [{}, true],
    [{ NODE_ENV: 'test' }, true],
    // Production-образ не публикует Swagger, пока его не включат явно.
    [{ NODE_ENV: 'production' }, false],
    [{ NODE_ENV: 'production', SWAGGER_ENABLED: 'true' }, true],
    [{ NODE_ENV: 'development', SWAGGER_ENABLED: 'false' }, false],
  ])('derives SWAGGER_ENABLED for %j', (env, enabled) => {
    expect(loadAppConfig({ ...REQUIRED, ...env }).swaggerEnabled).toBe(enabled);
  });

  it.each([
    [{}, true],
    // Dev-tools в production выключены, пока их не включат явно (§24.4).
    [{ NODE_ENV: 'production' }, false],
    [{ NODE_ENV: 'production', DEV_TOOLS_ENABLED: 'true' }, true],
  ])('derives DEV_TOOLS_ENABLED for %j', (env, enabled) => {
    expect(loadAppConfig({ ...REQUIRED, ...env }).devTools.enabled).toBe(enabled);
  });

  it('rejects a SWAGGER_ENABLED value that is not a boolean', () => {
    expect(() => loadAppConfig({ ...REQUIRED, SWAGGER_ENABLED: 'maybe' })).toThrow(
      '"SWAGGER_ENABLED" must be a boolean',
    );
  });

  describe('process kinds (§33.2)', () => {
    it('requires a JWT signing secret of at least 32 characters for the API', () => {
      expect(() => loadAppConfig({ ...REQUIRED, JWT_SECRET: undefined })).toThrow(
        '"JWT_SECRET" is required',
      );
      expect(() => loadAppConfig({ ...REQUIRED, JWT_SECRET: 'x'.repeat(31) })).toThrow(
        '"JWT_SECRET" length must be at least 32 characters long',
      );
    });

    it('rejects the .env.example placeholder without printing it', () => {
      const placeholder = readFileSync(join(__dirname, '../../../.env.example'), 'utf8').match(
        /^JWT_SECRET=(.*)$/m,
      )?.[1];
      expect(placeholder?.length).toBeGreaterThanOrEqual(32);
      let message = '';
      try {
        loadAppConfig({ ...REQUIRED, JWT_SECRET: placeholder });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('"JWT_SECRET" is the .env.example placeholder');
      expect(message).not.toContain(placeholder);
    });

    it.each(['worker', 'cli'] as const)('starts the %s without the API secret', (kind) => {
      const config = loadAppConfig({ ...REQUIRED, JWT_SECRET: undefined }, kind);
      expect(config.auth.jwtSecret).toBe('');
    });
  });

  describe('currency rates (§7.2, §25.5, §28.3)', () => {
    it('parses CURRENCY_RATES_EFFECTIVE_FROM with an offset into one moment in UTC', () => {
      const config = loadAppConfig({
        ...REQUIRED,
        CURRENCY_RATES_EFFECTIVE_FROM: '2026-03-01T12:00:00+03:00',
      });
      expect(config.currencyRatesEffectiveFrom.toISOString()).toBe('2026-03-01T09:00:00.000Z');
    });

    it('keeps the rates as decimals, not numbers', () => {
      const config = loadAppConfig({ ...REQUIRED });
      expect(config.currencyRates.get('THB')?.toFixed()).toBe('0.031');
      expect(typeof config.currencyRates.get('THB')).toBe('object');
    });

    it('accepts explicit scales for the configured currencies', () => {
      const config = loadAppConfig({
        ...REQUIRED,
        CURRENCY_RATES_USD: 'USD:1,EUR:1.08',
        CURRENCY_SCALES: 'USD:2,EUR:3',
      });
      expect([...config.currencyScales.entries()]).toEqual([
        ['USD', 2],
        ['EUR', 3],
      ]);
    });

    it.each([
      [{ CURRENCY_RATES_EFFECTIVE_FROM: 'yesterday' }, 'must be in iso format'],
      // Без смещения момент зависел бы от часового пояса процесса.
      [
        { CURRENCY_RATES_EFFECTIVE_FROM: '2026-01-01T00:00:00' },
        'fails to match the ISO 8601 with a Z or ±hh:mm offset pattern',
      ],
      [
        { CURRENCY_RATES_EFFECTIVE_FROM: '2026-01-01' },
        'fails to match the ISO 8601 with a Z or ±hh:mm offset pattern',
      ],
      [
        { CURRENCY_RATES_USD: 'USD:1,EUR:1.08' },
        'CURRENCY_SCALES: THB has no rate in CURRENCY_RATES_USD',
      ],
      [
        { CURRENCY_SCALES: 'USD:2,EUR:2,THB:2' },
        'CURRENCY_SCALES: scale of BTC is required (it has a rate)',
      ],
      [
        { CURRENCY_SCALES: 'USD:2,EUR:2,THB:2,BTC:9' },
        'CURRENCY_SCALES: scale of BTC must be at most 8',
      ],
      [{ CURRENCY_SCALES: 'USD:2,EUR:x' }, 'CURRENCY_SCALES: invalid entry "EUR:x"'],
    ])('rejects %j', (change, message) => {
      expect(() => loadAppConfig({ ...REQUIRED, ...change })).toThrow(message);
    });
  });

  it.each([
    [{ DATABASE_URL: undefined }, '"DATABASE_URL" is required'],
    [{ DATABASE_URL: 'mysql://u:p@h/db' }, '"DATABASE_URL" must be a valid uri'],
    [{ RABBITMQ_URL: undefined }, '"RABBITMQ_URL" is required'],
    [{ RABBITMQ_URL: 'http://rabbitmq:15672' }, '"RABBITMQ_URL" must be a valid uri'],
    [{ CURRENCY_RATES_USD: undefined }, '"CURRENCY_RATES_USD" is required'],
    [{ CURRENCY_RATES_USD: 'EUR:1.08' }, 'CURRENCY_RATES_USD: rate of USD is required'],
    [{ PORT: '70000' }, '"PORT" must be a valid port'],
    [{ LOG_LEVEL: 'verbose' }, '"LOG_LEVEL" must be one of'],
    [{ NODE_ENV: 'staging' }, '"NODE_ENV" must be one of'],
    [{ DATABASE_POOL_MAX: '0' }, '"DATABASE_POOL_MAX" must be greater than or equal to 1'],
    [{ DATABASE_API_POOL_MAX: '0' }, '"DATABASE_API_POOL_MAX" must be greater than or equal to 1'],
    [
      { DATABASE_LOCK_TIMEOUT_MS: '-1' },
      '"DATABASE_LOCK_TIMEOUT_MS" must be greater than or equal to 0',
    ],
    [
      { DATABASE_STATEMENT_TIMEOUT_MS: '1.5' },
      '"DATABASE_STATEMENT_TIMEOUT_MS" must be an integer',
    ],
    // Обработка строго по одному сообщению (§27.5): другое значение — ошибка запуска.
    [{ RABBITMQ_PREFETCH: '0' }, '"RABBITMQ_PREFETCH" must be 1'],
    [{ RABBITMQ_PREFETCH: '10' }, '"RABBITMQ_PREFETCH" must be 1'],
    [{ RABBITMQ_RETRY_DELAYS_MS: '300,,600' }, '"RABBITMQ_RETRY_DELAYS_MS" with value'],
    [{ CORS_ORIGINS: '*' }, '"CORS_ORIGINS" with value'],
    [{ AUTH_COOKIE_SAME_SITE: 'lenient' }, '"AUTH_COOKIE_SAME_SITE" must be one of'],
    // Тестовый режим X-Player-Id (§10.1) — не production bypass.
    [
      { NODE_ENV: 'production', LEADERBOARD_PLAYER_HEADER_TEST_MODE: 'true' },
      '"LEADERBOARD_PLAYER_HEADER_TEST_MODE" must be false when NODE_ENV=production',
    ],
  ])('rejects %j', (change, message) => {
    expect(() => loadAppConfig({ ...REQUIRED, ...change })).toThrow(message);
  });

  it('turns the X-Player-Id test mode on only explicitly and only outside production', () => {
    expect(loadAppConfig(REQUIRED).leaderboard.playerHeaderTestMode).toBe(false);
    for (const NODE_ENV of ['development', 'test']) {
      expect(
        loadAppConfig({ ...REQUIRED, NODE_ENV, LEADERBOARD_PLAYER_HEADER_TEST_MODE: 'true' })
          .leaderboard.playerHeaderTestMode,
      ).toBe(true);
    }
    expect(
      loadAppConfig({
        ...REQUIRED,
        NODE_ENV: 'production',
        LEADERBOARD_PLAYER_HEADER_TEST_MODE: 'false',
      }).leaderboard.playerHeaderTestMode,
    ).toBe(false);
  });

  it('reports every problem at once', () => {
    expect(() => loadAppConfig({ PORT: 'x' })).toThrow(
      /"PORT" must be a number.*"DATABASE_URL" is required.*"RABBITMQ_URL" is required/,
    );
  });
});
