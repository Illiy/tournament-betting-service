import { randomBytes } from 'node:crypto';

import type { ApiException } from '../../apps/api/src/common/filters/api-exception';
import { sqlStateOf } from '../../apps/api/src/infrastructure/database/database-errors';
import { LoginAttemptsService } from '../../apps/api/src/modules/auth/login-attempts.service';
import {
  type ThrottlerCounter,
  PostgresThrottlerStorage,
} from '../../apps/api/src/modules/auth/postgres-throttler.storage';
import { createIamContext, type IamContext, TEST_PASSWORD, uniqueEmail } from '../support/iam';
import { failureOf } from '../support/integration';

/** SQLSTATE check_violation: нарушено CHECK-ограничение. */
const CHECK_VIOLATION = '23514';

const MINUTE_MS = 60_000;
const CLIENT = { userAgent: 'integration-test', ipAddress: '127.0.0.1' };

/** Порог и срок блокировки входа в этом файле: 3 неудачи, 60 секунд. */
const ENV = { AUTH_LOGIN_MAX_FAILURES: '3', AUTH_LOGIN_LOCKOUT_SECONDS: '60' };

interface CounterRow {
  key: string;
  hits: number;
  blocked: boolean;
}

interface AttemptRow {
  failures: number;
  locked: boolean;
  locked_until: string | null;
}

const newKey = (): string => randomBytes(32).toString('hex');

/** Разрешённые и отклонённые ответы increment. */
const split = (results: ThrottlerCounter[]) => ({
  allowed: results.filter((result) => !result.isBlocked),
  blocked: results.filter((result) => result.isBlocked),
});

/**
 * §23.11: rate limit и блокировка входа — общие для всех экземпляров API счётчики в PostgreSQL.
 * Два контекста ниже — два «экземпляра API»: у каждого свой Nest-контейнер, свой пул соединений
 * и свои экземпляры сервисов; общая у них только база.
 */
describe('Shared rate limits on PostgreSQL', () => {
  let first: IamContext;
  let second: IamContext;

  beforeAll(async () => {
    first = await createIamContext({ env: ENV });
    second = await createIamContext({ env: ENV });
  });

  afterAll(async () => {
    await second?.close();
    await first?.close();
  });

  beforeEach(async () => {
    // Фоновые очистки прошлых тестов завершены: они не удалят строки, которые создаст тест.
    await Promise.all(
      [first, second].flatMap((ctx) => [
        ctx.get(PostgresThrottlerStorage).onApplicationShutdown(),
        ctx.get(LoginAttemptsService).onApplicationShutdown(),
      ]),
    );
    await first.prisma.$executeRaw`TRUNCATE rate_limit_counters, login_attempts`;
  });

  describe('PostgresThrottlerStorage', () => {
    const storageOf = (ctx: IamContext) => ctx.get(PostgresThrottlerStorage);

    const counter = async (key: string, throttler = 'auth'): Promise<CounterRow | undefined> => {
      const rows = await first.prisma.$queryRaw<CounterRow[]>`
        SELECT key, hits, COALESCE(blocked_until > NOW(), false) AS blocked
        FROM rate_limit_counters
        WHERE key = ${key} AND throttler = ${throttler}
      `;
      return rows[0];
    };

    it('counts hits in a window and blocks the request above the limit for blockDuration', async () => {
      const storage = storageOf(first);
      const key = newKey();

      const results: ThrottlerCounter[] = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        results.push(await storage.increment(key, MINUTE_MS, 3, 30_000, 'auth'));
      }

      expect(results.map((result) => [result.totalHits, result.isBlocked])).toEqual([
        [1, false],
        [2, false],
        [3, false],
        [4, true],
        // Пока блокировка действует, запросы отклоняются и не считаются.
        [4, true],
      ]);
      const [firstHit, , , blockedHit] = results;
      expect(firstHit?.timeToExpire).toBeGreaterThanOrEqual(58);
      expect(firstHit?.timeToExpire).toBeLessThanOrEqual(60);
      expect(firstHit?.timeToBlockExpire).toBe(0);
      expect(blockedHit?.timeToBlockExpire).toBeGreaterThanOrEqual(28);
      expect(blockedHit?.timeToBlockExpire).toBeLessThanOrEqual(30);
      await expect(counter(key)).resolves.toEqual({ key, hits: 4, blocked: true });
    });

    it('starts a new window once the block is over, even if the old window is not', async () => {
      const storage = storageOf(first);
      const key = newKey();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await storage.increment(key, MINUTE_MS, 2, MINUTE_MS, 'auth');
      }
      await expect(counter(key)).resolves.toMatchObject({ blocked: true });

      // Блокировка закончилась, окно ещё идёт.
      await first.prisma.$executeRaw`
        UPDATE rate_limit_counters
        SET blocked_until = NOW() - interval '1 second',
            window_expires_at = NOW() + interval '30 seconds',
            expires_at = NOW() + interval '30 seconds'
        WHERE key = ${key}
      `;
      const next = await storage.increment(key, MINUTE_MS, 2, MINUTE_MS, 'auth');

      expect(next).toMatchObject({ totalHits: 1, isBlocked: false, timeToBlockExpire: 0 });
      expect(next.timeToExpire).toBeGreaterThanOrEqual(58);
      await expect(counter(key)).resolves.toEqual({ key, hits: 1, blocked: false });
    });

    it('starts a new window once the old one has passed', async () => {
      const storage = storageOf(first);
      const key = newKey();
      await storage.increment(key, MINUTE_MS, 2, MINUTE_MS, 'auth');
      await storage.increment(key, MINUTE_MS, 2, MINUTE_MS, 'auth');

      await first.prisma.$executeRaw`
        UPDATE rate_limit_counters
        SET window_expires_at = NOW() - interval '1 second', expires_at = NOW() - interval '1 second'
        WHERE key = ${key}
      `;

      // Без нового окна третий запрос превысил бы лимит 2.
      await expect(storage.increment(key, MINUTE_MS, 2, MINUTE_MS, 'auth')).resolves.toMatchObject({
        totalHits: 1,
        isBlocked: false,
      });
    });

    it('keeps separate counters per key and per throttler name', async () => {
      const storage = storageOf(first);
      const key = newKey();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await storage.increment(key, MINUTE_MS, 1, MINUTE_MS, 'auth');
      }

      await expect(storage.increment(key, MINUTE_MS, 1, MINUTE_MS, 'auth')).resolves.toMatchObject({
        isBlocked: true,
      });
      await expect(
        storage.increment(key, MINUTE_MS, 1, MINUTE_MS, 'devtools'),
      ).resolves.toMatchObject({ totalHits: 1, isBlocked: false });
      await expect(
        storage.increment(newKey(), MINUTE_MS, 1, MINUTE_MS, 'auth'),
      ).resolves.toMatchObject({ totalHits: 1, isBlocked: false });
    });

    it('never lets parallel requests exceed the limit and loses no hit', async () => {
      const storage = storageOf(first);
      const key = newKey();

      const results = await Promise.all(
        Array.from({ length: 40 }, () => storage.increment(key, MINUTE_MS, 10, MINUTE_MS, 'auth')),
      );

      const { allowed, blocked } = split(results);
      expect(allowed).toHaveLength(10);
      expect(blocked).toHaveLength(30);
      // Каждый разрешённый запрос увидел свой номер: обновления не потерялись и не совпали.
      expect(allowed.map((result) => result.totalHits).sort((a, b) => a - b)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
      ]);
      await expect(counter(key)).resolves.toEqual({ key, hits: 11, blocked: true });
    });

    it('shares one limit between two API instances', async () => {
      const key = newKey();

      const results = await Promise.all(
        Array.from({ length: 30 }, (_, index) =>
          storageOf(index % 2 === 0 ? first : second).increment(
            key,
            MINUTE_MS,
            10,
            MINUTE_MS,
            'auth',
          ),
        ),
      );

      expect(split(results).allowed).toHaveLength(10);
      // Блокировку, включённую одним экземпляром, соблюдают оба.
      for (const ctx of [first, second]) {
        await expect(
          storageOf(ctx).increment(key, MINUTE_MS, 10, MINUTE_MS, 'auth'),
        ).resolves.toMatchObject({ isBlocked: true });
      }
    });

    it('sums the hits of two API instances within one window', async () => {
      const key = newKey();

      await storageOf(first).increment(key, MINUTE_MS, 3, MINUTE_MS, 'auth');
      await storageOf(second).increment(key, MINUTE_MS, 3, MINUTE_MS, 'auth');
      await storageOf(first).increment(key, MINUTE_MS, 3, MINUTE_MS, 'auth');

      // По отдельности ни один экземпляр не дошёл до лимита 3, вместе — дошли.
      await expect(
        storageOf(second).increment(key, MINUTE_MS, 3, MINUTE_MS, 'auth'),
      ).resolves.toMatchObject({ totalHits: 4, isBlocked: true });
    });

    it('deletes only the rows whose window and block are both over', async () => {
      const [expired, live, blocked] = [newKey(), newKey(), newKey()];
      await first.prisma.$executeRaw`
        INSERT INTO rate_limit_counters (key, throttler, hits, window_expires_at, blocked_until, expires_at)
        VALUES
          (${expired}, 'auth', 5, NOW() - interval '2 minutes', NULL, NOW() - interval '2 minutes'),
          (${live}, 'auth', 1, NOW() + interval '1 minute', NULL, NOW() + interval '1 minute'),
          (${blocked}, 'auth', 11, NOW() - interval '1 minute', NOW() + interval '1 minute',
           NOW() + interval '1 minute')
      `;

      await expect(storageOf(second).sweepExpired()).resolves.toBe(1);

      const keys = await first.prisma.$queryRaw<Array<{ key: string }>>`
        SELECT key FROM rate_limit_counters ORDER BY hits
      `;
      expect(keys).toEqual([{ key: live }, { key: blocked }]);
    });

    it.each<[string, string]>([
      ['a non-positive counter', 'hits'],
      ['a row that expires before its window', 'expires'],
    ])('rejects %s with a CHECK constraint', async (_case, broken) => {
      const key = newKey();
      const insert =
        broken === 'hits'
          ? first.prisma.$executeRaw`
              INSERT INTO rate_limit_counters (key, throttler, hits, window_expires_at, expires_at)
              VALUES (${key}, 'auth', 0, NOW(), NOW())`
          : first.prisma.$executeRaw`
              INSERT INTO rate_limit_counters (key, throttler, hits, window_expires_at, expires_at)
              VALUES (${key}, 'auth', 1, NOW() + interval '1 minute', NOW())`;

      expect(sqlStateOf(await failureOf(insert))).toBe(CHECK_VIOLATION);
    });
  });

  describe('LoginAttemptsService', () => {
    const attemptsOf = (ctx: IamContext) => ctx.get(LoginAttemptsService);

    /** Ключ строки считается в SQL (sha256 PostgreSQL), а не кодом сервиса. */
    const attempt = async (email: string): Promise<AttemptRow | undefined> => {
      const rows = await first.prisma.$queryRaw<AttemptRow[]>`
        SELECT
          failures,
          COALESCE(locked_until > NOW(), false) AS locked,
          to_char(locked_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS locked_until
        FROM login_attempts
        WHERE email_hash = encode(sha256(convert_to(${email}, 'UTF8')), 'hex')
      `;
      return rows[0];
    };

    it('locks the email on the configured failure for the configured time', async () => {
      const attempts = attemptsOf(first);
      const email = uniqueEmail();

      await expect(attempts.recordFailure(email)).resolves.toBe(false);
      await expect(attempts.recordFailure(email)).resolves.toBe(false);
      await expect(attempts.lockedForSeconds(email)).resolves.toBe(0);
      await expect(attempts.recordFailure(email)).resolves.toBe(true);

      const lockedFor = await attempts.lockedForSeconds(email);
      expect(lockedFor).toBeGreaterThanOrEqual(58);
      expect(lockedFor).toBeLessThanOrEqual(60);
      await expect(attempt(email)).resolves.toMatchObject({ failures: 3, locked: true });
      // Другой email не затронут.
      await expect(attempts.lockedForSeconds(uniqueEmail())).resolves.toBe(0);
    });

    it('neither counts failures nor extends the lock while it lasts', async () => {
      const attempts = attemptsOf(first);
      const email = uniqueEmail();
      for (let failure = 0; failure < 3; failure += 1) {
        await attempts.recordFailure(email);
      }
      const locked = await attempt(email);

      await expect(attempts.recordFailure(email)).resolves.toBe(false);

      await expect(attempt(email)).resolves.toEqual(locked);
    });

    it('starts over once the lock is over', async () => {
      const attempts = attemptsOf(first);
      const email = uniqueEmail();
      for (let failure = 0; failure < 3; failure += 1) {
        await attempts.recordFailure(email);
      }

      await first.prisma.$executeRaw`
        UPDATE login_attempts
        SET window_started_at = NOW() - interval '2 minutes',
            locked_until = NOW() - interval '1 second',
            expires_at = NOW() - interval '1 second'
        WHERE email_hash = encode(sha256(convert_to(${email}, 'UTF8')), 'hex')
      `;

      await expect(attempts.lockedForSeconds(email)).resolves.toBe(0);
      await expect(attempts.recordFailure(email)).resolves.toBe(false);
      await expect(attempt(email)).resolves.toMatchObject({ failures: 1, locked: false });
    });

    it('starts over once the window has passed without a lock', async () => {
      const attempts = attemptsOf(first);
      const email = uniqueEmail();
      await attempts.recordFailure(email);
      await attempts.recordFailure(email);

      await first.prisma.$executeRaw`
        UPDATE login_attempts
        SET window_started_at = NOW() - interval '61 seconds', expires_at = NOW() - interval '1 second'
        WHERE email_hash = encode(sha256(convert_to(${email}, 'UTF8')), 'hex')
      `;

      // В старом окне это была бы третья неудача и блокировка.
      await expect(attempts.recordFailure(email)).resolves.toBe(false);
      await expect(attempt(email)).resolves.toMatchObject({ failures: 1, locked: false });
    });

    it('clears the counter on reset', async () => {
      const attempts = attemptsOf(first);
      const email = uniqueEmail();
      await attempts.recordFailure(email);
      await attempts.recordFailure(email);

      await attempts.reset(email);

      await expect(attempt(email)).resolves.toBeUndefined();
      await expect(attempts.recordFailure(email)).resolves.toBe(false);
      await expect(attempt(email)).resolves.toMatchObject({ failures: 1 });
    });

    it('counts parallel failures without losing any and reports the lock exactly once', async () => {
      const attempts = attemptsOf(first);
      const email = uniqueEmail();

      const lockedNow = await Promise.all(
        Array.from({ length: 12 }, () => attempts.recordFailure(email)),
      );

      expect(lockedNow.filter(Boolean)).toHaveLength(1);
      await expect(attempt(email)).resolves.toMatchObject({ failures: 3, locked: true });
    });

    it('shares the failures and the lock between two API instances', async () => {
      const email = uniqueEmail();

      await expect(attemptsOf(first).recordFailure(email)).resolves.toBe(false);
      await expect(attemptsOf(second).recordFailure(email)).resolves.toBe(false);
      await expect(attemptsOf(first).recordFailure(email)).resolves.toBe(true);

      for (const ctx of [first, second]) {
        await expect(attemptsOf(ctx).lockedForSeconds(email)).resolves.toBeGreaterThan(0);
      }
      // Успешный вход на одном экземпляре сбрасывает счётчик для обоих.
      await attemptsOf(second).reset(email);
      await expect(attemptsOf(first).lockedForSeconds(email)).resolves.toBe(0);
    });

    it('locks the login through any API instance after failures on both', async () => {
      const { user } = await first.auth.register(
        { email: uniqueEmail(), password: TEST_PASSWORD },
        CLIENT,
      );
      const wrong = { email: user.email, password: 'wrong password!!' };

      for (const ctx of [first, second, first]) {
        expect(((await failureOf(ctx.auth.login(wrong, CLIENT))) as ApiException).code).toBe(
          'INVALID_CREDENTIALS',
        );
      }

      for (const ctx of [second, first]) {
        const locked = (await failureOf(
          ctx.auth.login({ email: user.email, password: TEST_PASSWORD }, CLIENT),
        )) as ApiException;
        expect(locked.getStatus()).toBe(429);
        expect(locked.code).toBe('LOGIN_TEMPORARILY_LOCKED');
        expect(locked.retryAfterSeconds).toBeGreaterThan(0);
      }
    });

    it('stores only the SHA-256 of the email', async () => {
      const email = uniqueEmail();

      await attemptsOf(first).recordFailure(email);

      const rows = await first.prisma.$queryRaw<Array<{ row: string; expected: string }>>`
        SELECT row_to_json(a)::text AS row, encode(sha256(convert_to(${email}, 'UTF8')), 'hex') AS expected
        FROM login_attempts a
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.row).toContain(rows[0]?.expected as string);
      expect(rows[0]?.row).not.toContain('@');
    });

    it('deletes only the rows whose window and lock are both over', async () => {
      const [expired, active, locked] = [uniqueEmail(), uniqueEmail(), uniqueEmail()];
      await first.prisma.$executeRaw`
        INSERT INTO login_attempts (email_hash, failures, window_started_at, locked_until, expires_at)
        VALUES
          (encode(sha256(convert_to(${expired}, 'UTF8')), 'hex'), 2,
           NOW() - interval '5 minutes', NULL, NOW() - interval '4 minutes'),
          (encode(sha256(convert_to(${active}, 'UTF8')), 'hex'), 1,
           NOW(), NULL, NOW() + interval '1 minute'),
          (encode(sha256(convert_to(${locked}, 'UTF8')), 'hex'), 3,
           NOW() - interval '5 minutes', NOW() + interval '1 minute', NOW() + interval '1 minute')
      `;

      await expect(attemptsOf(second).sweepExpired()).resolves.toBe(1);

      await expect(attempt(expired)).resolves.toBeUndefined();
      await expect(attempt(active)).resolves.toMatchObject({ failures: 1 });
      await expect(attempt(locked)).resolves.toMatchObject({ failures: 3, locked: true });
    });

    it('rejects a row that is not a SHA-256 hex key', async () => {
      const insert = first.prisma.$executeRaw`
        INSERT INTO login_attempts (email_hash, failures, window_started_at, expires_at)
        VALUES (${'player@example.com'.padEnd(64, 'x')}, 1, NOW(), NOW())
      `;

      expect(sqlStateOf(await failureOf(insert))).toBe(CHECK_VIOLATION);
    });
  });
});
