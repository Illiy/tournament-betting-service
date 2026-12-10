import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

import { ErrorCode } from '../../src/common/exceptions/error-codes';
import { findBet, playerScore, resetDatabase } from '../support/database';
import { rollbackEvent, settledEvent, uuid } from '../support/events';
import { createIntegrationContext, type IntegrationContext } from '../support/integration';

/** SQLSTATE «insufficient_privilege». */
const INSUFFICIENT_PRIVILEGE = '42501';

/** Роль с правами приложения: её создаёт миграция 20261210150000_application_role. */
const APP_ACCESS_ROLE = 'tournament_app_access';

function withCredentials(url: string, user: string, password: string): string {
  const parsed = new URL(url);
  parsed.username = user;
  parsed.password = password;
  return parsed.toString();
}

/**
 * DEC-042: приложение работает под пользователем, который входит в роль tournament_app_access.
 * Права роли достаточны для всех бизнес-операций и не дают менять журнал и inbox, удалять
 * данные и менять схему.
 */
describe('Application database role', () => {
  const url = process.env.DATABASE_URL ?? '';
  // Имя и пароль одноразовые: роли общие для кластера тестовой базы.
  const login = `tournament_app_test_${randomBytes(4).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  let admin: IntegrationContext;
  let app: IntegrationContext;
  let session: Client;

  beforeAll(async () => {
    admin = await createIntegrationContext();
    await admin.prisma.$executeRawUnsafe(
      `CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE ${APP_ACCESS_ROLE}`,
    );
    const appUrl = withCredentials(url, login, password);
    app = await createIntegrationContext({ env: { DATABASE_URL: appUrl } });
    session = new Client({ connectionString: appUrl });
    await session.connect();
  });

  afterAll(async () => {
    await session?.end();
    await app?.close();
    await admin.prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS ${login}`);
    await admin.close();
  });

  beforeEach(async () => {
    await resetDatabase(admin.prisma);
  });

  it('connects without superuser, DDL or role management rights', async () => {
    const result = await session.query<{
      user: string;
      superuser: boolean;
      createdb: boolean;
      createrole: boolean;
      member: boolean;
    }>(
      `SELECT current_user AS user, rolsuper AS superuser, rolcreatedb AS createdb,
              rolcreaterole AS createrole, pg_has_role(current_user, $1, 'MEMBER') AS member
       FROM pg_roles WHERE rolname = current_user`,
      [APP_ACCESS_ROLE],
    );
    expect(result.rows).toEqual([
      { user: login, superuser: false, createdb: false, createrole: false, member: true },
    ]);
  });

  it('runs settlement, redelivery, rollback and the leaderboard', async () => {
    const settled = settledEvent({ currency: 'EUR', winAmount: '100.00' });

    await expect(app.settled.handle(settled)).resolves.toEqual({ outcome: 'processed' });
    await expect(app.settled.handle(settled)).resolves.toEqual({ outcome: 'duplicate' });
    await expect(app.leaderboard.getLeaderboard(settled.playerId)).resolves.toMatchObject({
      currentPlayer: { playerId: settled.playerId, rank: 1, score: '108.000000' },
    });
    await expect(app.rollback.handle(rollbackEvent(settled))).resolves.toEqual({
      outcome: 'processed',
    });
    await expect(app.prisma.api.$queryRaw`SELECT 1 AS ok`).resolves.toEqual([{ ok: 1 }]);

    expect((await findBet(admin.prisma, settled.betId))?.status).toBe('ROLLED_BACK');
    await expect(playerScore(admin.prisma, settled.playerId)).resolves.toBe('0.000000');
  });

  it('reads what the business checks need: the inbox fingerprint and the player total', async () => {
    const settled = settledEvent();
    await app.settled.handle(settled);

    // Отпечаток из inbox (SELECT processed_events): тот же eventId с другим содержимым.
    await expect(app.settled.handle({ ...settled, winAmount: '1.00' })).rejects.toMatchObject({
      code: ErrorCode.EVENT_ID_CONFLICT,
    });
    // Граница итога в UPSERT читает player_scores.
    const playerId = uuid();
    await app.settled.handle(
      settledEvent({ playerId, currency: 'BTC', winAmount: '1052631578.94736842' }),
    );
    await expect(
      app.settled.handle(settledEvent({ playerId, currency: 'BTC', winAmount: '1' })),
    ).rejects.toMatchObject({ code: ErrorCode.SCORE_OUT_OF_RANGE });
  });

  it.each([
    ['update the ledger', 'UPDATE score_ledger SET amount = 0'],
    ['delete from the ledger', 'DELETE FROM score_ledger'],
    ['read the ledger', 'SELECT count(*) FROM score_ledger'],
    ['update the inbox', 'UPDATE processed_events SET payload_hash = NULL'],
    ['delete from the inbox', 'DELETE FROM processed_events'],
    ['delete a bet', 'DELETE FROM bets'],
    ['delete a player score', 'DELETE FROM player_scores'],
    ['truncate a table', 'TRUNCATE player_scores'],
    ['create a table', 'CREATE TABLE intruder (id integer)'],
    ['drop a table', 'DROP TABLE bets'],
    ['read the migration history', 'SELECT count(*) FROM _prisma_migrations'],
  ])('cannot %s', async (_, statement) => {
    await expect(session.query(statement)).rejects.toMatchObject({
      code: INSUFFICIENT_PRIVILEGE,
    });
  });
});
