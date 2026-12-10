import { Client } from 'pg';

import { classifyDatabaseError } from '../../apps/api/src/infrastructure/database/database-errors';
import type { TransactionClient } from '../../apps/api/src/infrastructure/database/transaction-runner.service';
import { failureOf, type IntegrationContext, withIntegrationContext } from '../support/integration';
import { hostAndPort, TcpProxy, viaProxy } from '../support/tcp-proxy';
import { eventually } from '../support/wait';

const SLEEP_SECONDS = 3;

type QueryPath = [string, (ctx: IntegrationContext) => Promise<unknown>];

/** Каждый путь, которым сервис ходит в PostgreSQL, с запросом, который выполняется секунды. */
const PATHS: QueryPath[] = [
  [
    'an event transaction (events pool)',
    (ctx) => ctx.transactions.run('connection-loss', (tx: TransactionClient) => sleepQuery(tx)),
  ],
  [
    'a leaderboard snapshot (api pool)',
    (ctx) =>
      ctx.transactions.readSnapshot('connection-loss', (tx: TransactionClient) => sleepQuery(tx)),
  ],
  ['a single query of the events pool', (ctx) => sleepQuery(ctx.prisma)],
  ['a single query of the api pool (readiness)', (ctx) => sleepQuery(ctx.prisma.api)],
];

function sleepQuery(client: Pick<TransactionClient, '$queryRaw'>): Promise<unknown> {
  return client.$queryRaw`SELECT pg_sleep(${SLEEP_SECONDS}::float8)`;
}

/**
 * Обрыв соединения посреди запроса (сеть, перезапуск PostgreSQL) — временная недоступность
 * базы, а не неожиданная ошибка: HTTP API отвечает 503, consumers встают на паузу (DEC-037).
 * Ошибка снимается с настоящего обрыва TCP через прокси, а не конструируется вручную.
 */
describe('Connection lost in the middle of a query', () => {
  const url = process.env.DATABASE_URL ?? '';
  let proxy: TcpProxy;
  let observer: Client;

  beforeAll(async () => {
    proxy = new TcpProxy(...hostAndPort(url, 5432));
    await proxy.start();
    // Наблюдатель подключён напрямую, мимо прокси: обрыв его не затрагивает.
    observer = new Client({ connectionString: url });
    await observer.connect();
  });

  afterAll(async () => {
    await observer.end();
    await proxy.close();
  });

  afterEach(async () => {
    // Сценарии независимы: база снова доступна, а запрос, оставшийся на сервере
    // после обрыва (PostgreSQL замечает его только при записи ответа), завершён.
    if (!proxy.isOpen) {
      await proxy.restore();
    }
    await observer.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid()
         AND query LIKE 'SELECT pg_sleep%'`,
    );
    await eventually(async () => expect(await sleepingQueries()).toBe(0));
  });

  async function sleepingQueries(): Promise<number> {
    const result = await observer.query<{ running: number }>(
      `SELECT count(*)::int AS running FROM pg_stat_activity
       WHERE datname = current_database() AND state = 'active'
         AND query LIKE 'SELECT pg_sleep%'`,
    );
    return result.rows[0]?.running ?? 0;
  }

  it.each(PATHS)('classifies a cut during %s as an unavailable database', async (_, query) => {
    await withIntegrationContext({ env: { DATABASE_URL: viaProxy(url, proxy) } }, async (ctx) => {
      const failure = failureOf(query(ctx));
      // До обрыва запрос действительно выполняется в PostgreSQL.
      await eventually(async () => expect(await sleepingQueries()).toBe(1), {
        timeoutMs: 10_000,
        intervalMs: 20,
      });

      const cutAt = Date.now();
      await proxy.cut();
      const error = await failure;

      // Ошибка пришла сразу после обрыва, а не по истечении запроса.
      expect(Date.now() - cutAt).toBeLessThan(SLEEP_SECONDS * 1000);
      expect(classifyDatabaseError(error)).toBe('unavailable');
    });
  });
});
