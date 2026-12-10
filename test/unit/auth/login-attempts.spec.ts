import type { PinoLogger } from 'nestjs-pino';

import type { PrismaService } from '../../../apps/api/src/infrastructure/database/prisma.service';
import {
  loginAttemptKeyOf,
  LoginAttemptsService,
} from '../../../apps/api/src/modules/auth/login-attempts.service';
import { unitConfig } from '../../support/unit';

type RawCall = [TemplateStringsArray, ...unknown[]];

/** PrismaService без PostgreSQL: тест задаёт ответы и видит SQL и его параметры. */
function fakeDatabase() {
  const queryRaw = jest.fn((..._call: RawCall): Promise<unknown[]> => Promise.resolve([]));
  const executeRaw = jest.fn((..._call: RawCall): Promise<number> => Promise.resolve(0));
  return {
    prisma: { api: { $queryRaw: queryRaw, $executeRaw: executeRaw } } as unknown as PrismaService,
    queryRaw,
    executeRaw,
  };
}

const sqlOf = (call: RawCall | undefined): string => (call?.[0] ?? []).join('$');
const valuesOf = (call: RawCall | undefined): unknown[] => call?.slice(1) ?? [];

/**
 * §23.11: блокировка входа по email. Семантику окна, блокировки, параллельных неудач и нескольких
 * экземпляров API проверяет integration-тест на PostgreSQL (test/integration/rate-limits.spec.ts);
 * здесь — то, что сервис передаёт в базу, и фоновая очистка.
 */
describe('LoginAttemptsService', () => {
  const config = unitConfig({ AUTH_LOGIN_MAX_FAILURES: '3', AUTH_LOGIN_LOCKOUT_SECONDS: '60' });
  const email = 'player@example.com';
  const ip = '203.0.113.7';
  let database: ReturnType<typeof fakeDatabase>;
  let logger: { warn: jest.Mock };
  let attempts: LoginAttemptsService;

  beforeEach(() => {
    database = fakeDatabase();
    logger = { warn: jest.fn() };
    attempts = new LoginAttemptsService(database.prisma, config, logger as unknown as PinoLogger);
  });

  afterEach(async () => {
    await attempts.onApplicationShutdown();
    jest.restoreAllMocks();
  });

  it('keys rows by the SHA-256 of the email and the IP: neither reaches the database', async () => {
    database.queryRaw.mockResolvedValue([{ locked_now: false }]);

    await attempts.lockedForSeconds(email, ip);
    await attempts.recordFailure(email, ip);
    await attempts.reset(email, ip);

    // SHA-256 строки 'player@example.com\n203.0.113.7' (hex), посчитанный независимо от кода
    // сервиса (`printf 'player@example.com\n203.0.113.7' | sha256sum`).
    const key = 'a655bd6784b3f379d2a7ddf6ae5a5a1e43001bc6e600f2ce3ea112aef8a69932';
    expect(loginAttemptKeyOf(email, ip)).toBe(key);
    const calls = [...database.queryRaw.mock.calls, ...database.executeRaw.mock.calls];
    for (const call of calls) {
      expect(JSON.stringify(valuesOf(call))).not.toContain(email);
      expect(JSON.stringify(valuesOf(call))).not.toContain(ip);
    }
    expect(valuesOf(database.queryRaw.mock.calls[0])).toEqual([key]);
    expect(valuesOf(database.queryRaw.mock.calls[1])[0]).toBe(key);
    const resetCall = database.executeRaw.mock.calls.find((call) =>
      sqlOf(call).includes('WHERE attempt_key = $'),
    );
    expect(valuesOf(resetCall)).toEqual([key]);
  });

  it('gives every address its own key, and an unknown address one more', () => {
    // `printf 'player@example.com\n' | sha256sum`: IP неизвестен — пустая строка.
    expect(loginAttemptKeyOf(email, null)).toBe(
      '072801d22e0d71fcc2f24170a7affdb8a64bcc4d0ccfdfe741009fcc723a0da0',
    );
    const keys = new Set([
      loginAttemptKeyOf(email, ip),
      loginAttemptKeyOf(email, '203.0.113.8'),
      loginAttemptKeyOf(email, null),
      loginAttemptKeyOf('other@example.com', ip),
    ]);
    expect(keys.size).toBe(4);
  });

  it('returns the remaining lock from the database, 0 without a lock', async () => {
    database.queryRaw.mockResolvedValueOnce([{ seconds: 42 }]).mockResolvedValueOnce([]);

    await expect(attempts.lockedForSeconds(email, ip)).resolves.toBe(42);
    await expect(attempts.lockedForSeconds(email, ip)).resolves.toBe(0);
    expect(sqlOf(database.queryRaw.mock.calls[0])).toContain('locked_until > NOW()');
  });

  it('records a failure in one atomic upsert with the configured limits', async () => {
    database.queryRaw.mockResolvedValueOnce([{ locked_now: true }]);

    await expect(attempts.recordFailure(email, ip)).resolves.toBe(true);

    expect(database.queryRaw).toHaveBeenCalledTimes(1);
    const call = database.queryRaw.mock.calls[0];
    expect(sqlOf(call)).toContain('INSERT INTO login_attempts');
    expect(sqlOf(call)).toContain('ON CONFLICT (attempt_key) DO UPDATE');
    expect(valuesOf(call)).toEqual(expect.arrayContaining([loginAttemptKeyOf(email, ip), 3, 60]));
    // Ни email, ни другие значения из запроса клиента не попадают в текст SQL.
    expect(sqlOf(call)).not.toContain(email);
  });

  it('reports no new lock when the upsert does not lock', async () => {
    database.queryRaw.mockResolvedValueOnce([{ locked_now: false }]);

    await expect(attempts.recordFailure(email, ip)).resolves.toBe(false);
  });

  it('deletes expired rows in the background at most once a minute per process', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    database.queryRaw.mockResolvedValue([{ locked_now: false }]);
    const sweeps = () =>
      database.executeRaw.mock.calls.filter((call) => sqlOf(call).includes('expires_at < NOW()'))
        .length;

    await attempts.recordFailure(email, ip);
    await attempts.onApplicationShutdown();
    expect(sweeps()).toBe(1);

    now += 59_999;
    await attempts.recordFailure(email, ip);
    await attempts.onApplicationShutdown();
    expect(sweeps()).toBe(1);

    now += 1;
    await attempts.recordFailure(email, ip);
    await attempts.onApplicationShutdown();
    expect(sweeps()).toBe(2);
  });

  it('logs a failed cleanup without failing the login attempt', async () => {
    database.queryRaw.mockResolvedValue([{ locked_now: false }]);
    database.executeRaw.mockRejectedValueOnce(new Error('connection lost'));

    await expect(attempts.recordFailure(email, ip)).resolves.toBe(false);
    await attempts.onApplicationShutdown();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: 'connection lost' }),
      'Failed to delete expired login attempts',
    );
  });

  it('deletes in batches until a batch is not full, at most 20 batches', async () => {
    database.executeRaw
      .mockResolvedValueOnce(1_000)
      .mockResolvedValueOnce(1_000)
      .mockResolvedValueOnce(7);

    await expect(attempts.sweepExpired()).resolves.toBe(2_007);
    expect(database.executeRaw).toHaveBeenCalledTimes(3);
    expect(valuesOf(database.executeRaw.mock.calls[0])).toEqual([1_000]);

    database.executeRaw.mockReset();
    database.executeRaw.mockResolvedValue(1_000);
    await expect(attempts.sweepExpired()).resolves.toBe(20_000);
    expect(database.executeRaw).toHaveBeenCalledTimes(20);
  });

  it('waits for a running cleanup on shutdown', async () => {
    let finish: (count: number) => void = () => undefined;
    database.queryRaw.mockResolvedValue([{ locked_now: false }]);
    database.executeRaw.mockReturnValueOnce(
      new Promise<number>((resolve) => {
        finish = resolve;
      }),
    );
    await attempts.recordFailure(email, ip);

    let closed = false;
    const shutdown = attempts.onApplicationShutdown().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);

    finish(0);
    await shutdown;
    expect(closed).toBe(true);
  });
});
