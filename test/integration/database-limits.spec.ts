import type { PrismaClient } from '../../apps/api/src/infrastructure/database/generated/prisma/client';
import {
  classifyDatabaseError,
  sqlStateOf,
} from '../../apps/api/src/infrastructure/database/database-errors';
import { findBet, isEventProcessed, playerScore, resetDatabase } from '../support/database';
import { registerPlayersOf, settledEvent, uuid } from '../support/events';
import {
  createIntegrationContext,
  failureOf,
  type IntegrationContext,
  withIntegrationContext,
} from '../support/integration';
import { eventually } from '../support/wait';

interface SessionSettings {
  applicationName: string;
  lockTimeout: string;
  statementTimeout: string;
  idleInTransaction: string;
}

async function sessionSettings(client: PrismaClient): Promise<SessionSettings | undefined> {
  const rows = await client.$queryRaw<SessionSettings[]>`
    SELECT
      current_setting('application_name') AS "applicationName",
      current_setting('lock_timeout') AS "lockTimeout",
      current_setting('statement_timeout') AS "statementTimeout",
      current_setting('idle_in_transaction_session_timeout') AS "idleInTransaction"
  `;
  return rows[0];
}

/** Транзакция, которая держит соединение (и, если нужно, блокировку) до release(). */
function holdTransaction(
  client: PrismaClient,
  work: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<unknown>,
) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markHeld!: () => void;
  const held = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  const done = client.$transaction(
    async (tx) => {
      await work(tx);
      markHeld();
      await released;
    },
    { maxWait: 10_000, timeout: 20_000 },
  );
  return { held, release, done };
}

/** Пулы соединений и ограничения ожидания в PostgreSQL (DEC-036). */
describe('Database pools and timeouts', () => {
  let ctx: IntegrationContext;

  beforeAll(async () => {
    ctx = await createIntegrationContext();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
  });

  it('opens the connections of both pools with their name and the configured limits', async () => {
    await withIntegrationContext(
      { env: { DATABASE_LOCK_TIMEOUT_MS: '1234', DATABASE_STATEMENT_TIMEOUT_MS: '5678' } },
      async (limited) => {
        await expect(sessionSettings(limited.prisma)).resolves.toEqual({
          applicationName: 'tournament-betting-test:events',
          lockTimeout: '1234ms',
          statementTimeout: '5678ms',
          idleInTransaction: '30s',
        });
        await expect(sessionSettings(limited.prisma.api)).resolves.toEqual({
          applicationName: 'tournament-betting-test:api',
          lockTimeout: '1234ms',
          statementTimeout: '5678ms',
          idleInTransaction: '30s',
        });
      },
    );
  });

  it('leaves the server default when a timeout is set to 0', async () => {
    await withIntegrationContext(
      { env: { DATABASE_LOCK_TIMEOUT_MS: '0', DATABASE_STATEMENT_TIMEOUT_MS: '0' } },
      async (unlimited) => {
        await expect(sessionSettings(unlimited.prisma)).resolves.toMatchObject({
          lockTimeout: '0',
          statementTimeout: '0',
        });
      },
    );
  });

  it('gives up waiting for a row lock after lock_timeout and applies nothing', async () => {
    const first = settledEvent();
    await registerPlayersOf(ctx.prisma, first);
    await ctx.settled.handle(first);
    const next = settledEvent({ playerId: first.playerId, winAmount: '10.00' });

    await withIntegrationContext({ env: { DATABASE_LOCK_TIMEOUT_MS: '300' } }, async (limited) => {
      // Другая транзакция держит строку player_scores этого игрока.
      const holder = holdTransaction(
        ctx.prisma,
        (tx) =>
          tx.$queryRaw`SELECT 1 FROM player_scores WHERE player_id = ${first.playerId}::uuid FOR UPDATE`,
      );
      try {
        await holder.held;
        const started = Date.now();

        const error = await failureOf(limited.settled.handle(next));

        expect(Date.now() - started).toBeLessThan(3_000);
        expect(sqlStateOf(error)).toBe('55P03');
        expect(classifyDatabaseError(error)).toBe('timeout');
      } finally {
        holder.release();
        await holder.done;
      }

      await expect(findBet(ctx.prisma, next.betId)).resolves.toBeNull();
      await expect(isEventProcessed(ctx.prisma, next.eventId)).resolves.toBe(false);
      // Блокировка снята: то же событие применяется.
      await expect(limited.settled.handle(next)).resolves.toEqual({ outcome: 'processed' });
      await expect(playerScore(ctx.prisma, first.playerId)).resolves.toBe('35.500000');
    });
  });

  it('cancels a statement that runs longer than statement_timeout in both pools', async () => {
    await withIntegrationContext(
      { env: { DATABASE_STATEMENT_TIMEOUT_MS: '200' } },
      async (limited) => {
        for (const client of [limited.prisma, limited.prisma.api]) {
          const error = await failureOf(client.$queryRaw`SELECT pg_sleep(3)`);

          expect(sqlStateOf(error)).toBe('57014');
          expect(classifyDatabaseError(error)).toBe('timeout');
        }
      },
    );
  });

  it('answers the leaderboard while every connection of the events pool is busy', async () => {
    await withIntegrationContext(
      { env: { DATABASE_POOL_MAX: '2', DATABASE_API_POOL_MAX: '2', RABBITMQ_PREFETCH: '1' } },
      async (small) => {
        const holders = [1, 2].map(() =>
          holdTransaction(small.prisma, (tx) => tx.$queryRaw`SELECT 1`),
        );
        try {
          await Promise.all(holders.map((holder) => holder.held));
          expect(small.prisma.pool.totalCount).toBe(2);
          expect(small.prisma.pool.idleCount).toBe(0);
          const started = Date.now();

          await expect(small.leaderboard.getLeaderboard(uuid())).resolves.toMatchObject({
            top: [],
            currentPlayer: null,
          });

          expect(Date.now() - started).toBeLessThan(2_000);
          // Игрок события регистрируется через пул основного контекста: пул events занят.
          const event = settledEvent();
          await registerPlayersOf(ctx.prisma, event);
          // Обработка событий тем временем ждёт свободное соединение своего пула.
          const waiting = small.settled.handle(event);
          await eventually(() => expect(small.prisma.pool.waitingCount).toBe(1));
          holders[0]?.release();
          await expect(waiting).resolves.toEqual({ outcome: 'processed' });
        } finally {
          for (const holder of holders) {
            holder.release();
          }
          await Promise.allSettled(holders.map((holder) => holder.done));
        }
      },
    );
  });
});
