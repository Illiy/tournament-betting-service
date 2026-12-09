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
      database: { url: REQUIRED.DATABASE_URL, poolMax: 10, transactionMaxRetries: 3 },
      rabbitmq: { url: REQUIRED.RABBITMQ_URL, prefetch: 10, maxRetries: 5, retryDelayMs: 10000 },
    });
    expect([...config.currencyRates.keys()]).toEqual(['USD', 'EUR']);
  });

  it('converts numeric strings from the environment', () => {
    const config = loadAppConfig({
      ...REQUIRED,
      PORT: '8080',
      DATABASE_POOL_MAX: '25',
      RABBITMQ_PREFETCH: '50',
      RABBITMQ_RETRY_DELAY_MS: '2500',
    });

    expect(config.port).toBe(8080);
    expect(config.database.poolMax).toBe(25);
    expect(config.rabbitmq.prefetch).toBe(50);
    expect(config.rabbitmq.retryDelayMs).toBe(2500);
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
