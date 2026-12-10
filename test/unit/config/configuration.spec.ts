import { loadAppConfig } from '../../../src/config/configuration';

const REQUIRED = {
  DATABASE_URL: 'postgresql://bets:secret@localhost:5432/bets',
  RABBITMQ_URL: 'amqp://bets:secret@localhost:5672',
  CURRENCY_RATES_USD: 'USD:1,EUR:1.08',
};

/** §16: проверка переменных окружения при старте (@nestjs/config + Joi). */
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
      rabbitmq: { url: REQUIRED.RABBITMQ_URL, prefetch: 10, maxRetries: 5, retryDelayMs: 10000 },
    });
    expect([...config.currencyRates.keys()]).toEqual(['USD', 'EUR']);
  });

  it('converts numeric strings from the environment', () => {
    const config = loadAppConfig({
      ...REQUIRED,
      PORT: '8080',
      DATABASE_POOL_MAX: '100',
      DATABASE_API_POOL_MAX: '4',
      DATABASE_LOCK_TIMEOUT_MS: '0',
      DATABASE_STATEMENT_TIMEOUT_MS: '30000',
      RABBITMQ_PREFETCH: '50',
      RABBITMQ_RETRY_DELAY_MS: '2500',
    });

    expect(config.port).toBe(8080);
    expect(config.database.poolMax).toBe(100);
    expect(config.database.apiPoolMax).toBe(4);
    expect(config.database.lockTimeoutMs).toBe(0);
    expect(config.database.statementTimeoutMs).toBe(30000);
    expect(config.rabbitmq.prefetch).toBe(50);
    expect(config.rabbitmq.retryDelayMs).toBe(2500);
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

  it('rejects a SWAGGER_ENABLED value that is not a boolean', () => {
    expect(() => loadAppConfig({ ...REQUIRED, SWAGGER_ENABLED: 'maybe' })).toThrow(
      '"SWAGGER_ENABLED" must be a boolean',
    );
  });

  // DEC-036: каждое сообщение в обработке держит соединение, consumers два.
  it('requires an events pool of at least 2 x RABBITMQ_PREFETCH connections', () => {
    expect(() =>
      loadAppConfig({ ...REQUIRED, DATABASE_POOL_MAX: '19', RABBITMQ_PREFETCH: '10' }),
    ).toThrow(
      '"DATABASE_POOL_MAX" must be at least 2 × RABBITMQ_PREFETCH (20): every message in flight needs its own connection',
    );
    expect(
      loadAppConfig({ ...REQUIRED, DATABASE_POOL_MAX: '20', RABBITMQ_PREFETCH: '10' }).database
        .poolMax,
    ).toBe(20);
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
    [{ RABBITMQ_MAX_RETRIES: '1.5' }, '"RABBITMQ_MAX_RETRIES" must be an integer'],
  ])('rejects %j', (change, message) => {
    expect(() => loadAppConfig({ ...REQUIRED, ...change })).toThrow(message);
  });

  it('reports every problem at once', () => {
    expect(() => loadAppConfig({ PORT: 'x' })).toThrow(
      /"PORT" must be a number.*"DATABASE_URL" is required.*"RABBITMQ_URL" is required/,
    );
  });
});
