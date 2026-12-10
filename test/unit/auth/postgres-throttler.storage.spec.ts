import type { PinoLogger } from 'nestjs-pino';

import type { PrismaService } from '../../../apps/api/src/infrastructure/database/prisma.service';
import { PostgresThrottlerStorage } from '../../../apps/api/src/modules/auth/postgres-throttler.storage';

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

const KEY = 'a'.repeat(64);

/**
 * §23.11: общее хранилище rate limit в PostgreSQL. Окно, блокировку, параллельные запросы и общий
 * лимит нескольких экземпляров API проверяет integration-тест на PostgreSQL
 * (test/integration/rate-limits.spec.ts); здесь — контракт ThrottlerStorage и фоновая очистка.
 */
describe('PostgresThrottlerStorage', () => {
  let database: ReturnType<typeof fakeDatabase>;
  let logger: { warn: jest.Mock };
  let storage: PostgresThrottlerStorage;

  beforeEach(() => {
    database = fakeDatabase();
    logger = { warn: jest.fn() };
    storage = new PostgresThrottlerStorage(database.prisma, logger as unknown as PinoLogger);
  });

  afterEach(async () => {
    await storage.onApplicationShutdown();
    jest.restoreAllMocks();
  });

  it('counts a hit in one atomic upsert keyed by the key and the throttler name', async () => {
    database.queryRaw.mockResolvedValueOnce([
      { hits: 3, time_to_expire: 41, is_blocked: false, time_to_block_expire: 0 },
    ]);

    await expect(storage.increment(KEY, 60_000, 10, 30_000, 'auth')).resolves.toEqual({
      totalHits: 3,
      timeToExpire: 41,
      isBlocked: false,
      timeToBlockExpire: 0,
    });

    expect(database.queryRaw).toHaveBeenCalledTimes(1);
    const call = database.queryRaw.mock.calls[0];
    expect(sqlOf(call)).toContain('INSERT INTO rate_limit_counters');
    expect(sqlOf(call)).toContain('ON CONFLICT (key, throttler) DO UPDATE');
    // Ключ и имя лимита — параметры, а не часть текста SQL.
    expect(sqlOf(call)).not.toContain(KEY);
    expect(valuesOf(call).slice(0, 2)).toEqual([KEY, 'auth']);
    expect(valuesOf(call)).toEqual(expect.arrayContaining([60_000, 10, 30_000]));
  });

  it('reports the block and its remaining seconds', async () => {
    database.queryRaw.mockResolvedValueOnce([
      { hits: 11, time_to_expire: 12, is_blocked: true, time_to_block_expire: 30 },
    ]);

    await expect(storage.increment(KEY, 60_000, 10, 30_000, 'auth')).resolves.toEqual({
      totalHits: 11,
      timeToExpire: 12,
      isBlocked: true,
      timeToBlockExpire: 30,
    });
  });

  it('gives no block time while the client is not blocked', async () => {
    // После истёкшей блокировки SQL может вернуть неположительный остаток: клиенту он не нужен.
    database.queryRaw.mockResolvedValueOnce([
      { hits: 1, time_to_expire: 60, is_blocked: false, time_to_block_expire: -5 },
    ]);

    await expect(storage.increment(KEY, 60_000, 10, 60_000, 'auth')).resolves.toMatchObject({
      isBlocked: false,
      timeToBlockExpire: 0,
    });
  });

  it('passes whole milliseconds of at least 1 to the database', async () => {
    database.queryRaw.mockResolvedValueOnce([
      { hits: 1, time_to_expire: 1, is_blocked: false, time_to_block_expire: 0 },
    ]);

    await storage.increment(KEY, 1500.7, 5, 0.2, 'devtools');

    const values = valuesOf(database.queryRaw.mock.calls[0]);
    expect(values).toContain(1500);
    expect(values).toContain(1);
    expect(values).not.toContain(1500.7);
    expect(values).not.toContain(0.2);
  });

  it('fails loudly when the upsert returns no row', async () => {
    database.queryRaw.mockResolvedValueOnce([]);

    await expect(storage.increment(KEY, 60_000, 10, 60_000, 'auth')).rejects.toThrow(
      'INSERT INTO rate_limit_counters returned no row',
    );
  });

  it('deletes expired rows in the background at most once a minute per process', async () => {
    let now = 5_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    database.queryRaw.mockResolvedValue([
      { hits: 1, time_to_expire: 60, is_blocked: false, time_to_block_expire: 0 },
    ]);
    const sweeps = () =>
      database.executeRaw.mock.calls.filter((call) =>
        sqlOf(call).includes('DELETE FROM rate_limit_counters'),
      ).length;

    await storage.increment(KEY, 60_000, 10, 60_000, 'auth');
    await storage.onApplicationShutdown();
    expect(sweeps()).toBe(1);

    now += 59_999;
    await storage.increment(KEY, 60_000, 10, 60_000, 'auth');
    await storage.onApplicationShutdown();
    expect(sweeps()).toBe(1);

    now += 1;
    await storage.increment(KEY, 60_000, 10, 60_000, 'auth');
    await storage.onApplicationShutdown();
    expect(sweeps()).toBe(2);
    expect(sqlOf(database.executeRaw.mock.calls[0])).toContain('expires_at < NOW()');
  });

  it('logs a failed cleanup without failing the request', async () => {
    database.queryRaw.mockResolvedValue([
      { hits: 1, time_to_expire: 60, is_blocked: false, time_to_block_expire: 0 },
    ]);
    database.executeRaw.mockRejectedValueOnce(new Error('connection lost'));

    await expect(storage.increment(KEY, 60_000, 10, 60_000, 'auth')).resolves.toMatchObject({
      totalHits: 1,
    });
    await storage.onApplicationShutdown();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: 'connection lost' }),
      'Failed to delete expired rate limit counters',
    );
  });

  it('deletes in batches until a batch is not full, at most 20 batches', async () => {
    database.executeRaw.mockResolvedValueOnce(1_000).mockResolvedValueOnce(999);

    await expect(storage.sweepExpired()).resolves.toBe(1_999);
    expect(database.executeRaw).toHaveBeenCalledTimes(2);
    expect(valuesOf(database.executeRaw.mock.calls[0])).toEqual([1_000]);

    database.executeRaw.mockReset();
    database.executeRaw.mockResolvedValue(1_000);
    await expect(storage.sweepExpired()).resolves.toBe(20_000);
    expect(database.executeRaw).toHaveBeenCalledTimes(20);
  });
});
