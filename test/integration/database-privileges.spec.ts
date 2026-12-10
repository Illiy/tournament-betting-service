import { randomBytes, randomUUID } from 'node:crypto';

import { Client } from 'pg';

/** SQLSTATE «insufficient_privilege»: нет права, не владелец объекта. */
const INSUFFICIENT_PRIVILEGE = '42501';

/** Роли процессов: их создаёт и наделяет правами миграция 20261210170000_v1_4_users_rates_ordering. */
const API_ROLE = 'tournament_api_access';
const WORKER_ROLE = 'tournament_worker_access';
/** Общая роль v1.0: после v1.4 у неё нет прав на таблицы. */
const LEGACY_ROLE = 'tournament_app_access';

const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];

/**
 * Ожидаемые права на таблицы (§31.1, §31.4). Таблица, которой нет в списке, не должна быть
 * доступна ни одной роли: новая таблица требует явного решения о правах.
 */
const API_PRIVILEGES: Record<string, string[]> = {
  admin_audit_log: ['INSERT', 'SELECT'],
  auth_sessions: ['INSERT', 'SELECT', 'UPDATE'],
  bets: ['SELECT'],
  currency_rate_snapshots: ['SELECT'],
  event_diagnostics: ['INSERT', 'SELECT'],
  // Общие счётчики rate limit и блокировки входа (§23.11): пишет и очищает только API.
  login_attempts: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  // INSERT — только на колонку player_id (нулевая строка регистрации, DEC-074): в правах на
  // таблицу его нет, колонки проверяет отдельный тест.
  player_scores: ['SELECT'],
  processed_events: ['SELECT'],
  rate_limit_counters: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  refresh_tokens: ['INSERT', 'SELECT', 'UPDATE'],
  score_ledger: ['SELECT'],
  users: ['INSERT', 'SELECT', 'UPDATE'],
};

const WORKER_PRIVILEGES: Record<string, string[]> = {
  admin_audit_log: ['INSERT', 'SELECT'],
  bets: ['INSERT', 'SELECT', 'UPDATE'],
  currency_rate_snapshots: ['INSERT', 'SELECT'],
  event_diagnostics: ['DELETE', 'INSERT', 'SELECT'],
  player_scores: ['INSERT', 'SELECT', 'UPDATE'],
  processed_events: ['INSERT', 'SELECT'],
  score_ledger: ['INSERT', 'SELECT'],
  users: ['SELECT'],
};

/** Операции, запрещённые обоим процессам: DDL, очистка таблиц, история миграций. */
const FORBIDDEN_FOR_BOTH: Array<[string, string]> = [
  ['truncate a table', 'TRUNCATE player_scores'],
  ['create a table', 'CREATE TABLE intruder (id integer)'],
  [
    'create a function',
    'CREATE FUNCTION intruder() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$',
  ],
  ['create a schema', 'CREATE SCHEMA intruder'],
  ['drop a table', 'DROP TABLE bets'],
  ['alter a table', 'ALTER TABLE score_ledger ADD COLUMN intruder integer'],
  ['drop a constraint', 'ALTER TABLE bets DROP CONSTRAINT chk_bets_stake_positive'],
  ['create an index', 'CREATE INDEX intruder ON bets (currency)'],
  ['read the migration history', 'SELECT count(*) FROM _prisma_migrations'],
];

const FORBIDDEN_FOR_WORKER: Array<[string, string]> = [
  ['update the ledger', 'UPDATE score_ledger SET amount = 0'],
  ['delete from the ledger', 'DELETE FROM score_ledger'],
  ['update the inbox', "UPDATE processed_events SET event_type = 'bet.rollback'"],
  ['delete from the inbox', 'DELETE FROM processed_events'],
  ['update a rate snapshot', 'UPDATE currency_rate_snapshots SET rate_to_usd = 2'],
  ['delete a rate snapshot', 'DELETE FROM currency_rate_snapshots'],
  ['delete a bet', 'DELETE FROM bets'],
  ['delete a player score', 'DELETE FROM player_scores'],
  ['create a user', "INSERT INTO users (email, password_hash) VALUES ('worker@test.example', 'x')"],
  ['change a user', "UPDATE users SET status = 'BLOCKED'"],
  ['read sessions', 'SELECT count(*) FROM auth_sessions'],
  ['read refresh tokens', 'SELECT count(*) FROM refresh_tokens'],
  ['read rate limit counters', 'SELECT count(*) FROM rate_limit_counters'],
  [
    'write a rate limit counter',
    `INSERT INTO rate_limit_counters (key, throttler, hits, window_expires_at, expires_at)
     VALUES ('worker', 'auth', 1, NOW(), NOW())`,
  ],
  ['delete rate limit counters', 'DELETE FROM rate_limit_counters'],
  ['read login attempts', 'SELECT count(*) FROM login_attempts'],
  ['delete login attempts', 'DELETE FROM login_attempts'],
  ['update the audit log', "UPDATE admin_audit_log SET action = 'changed'"],
  ['delete from the audit log', 'DELETE FROM admin_audit_log'],
  ['update a diagnostic record', "UPDATE event_diagnostics SET stage = 'DUPLICATE'"],
];

const FORBIDDEN_FOR_API: Array<[string, string]> = [
  [
    'create a bet',
    `INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, status, bet_version)
     VALUES (gen_random_uuid(), gen_random_uuid(), 'USD', 1, 0, 'PENDING', 1)`,
  ],
  ['update a bet', "UPDATE bets SET status = 'ROLLED_BACK'"],
  ['delete a bet', 'DELETE FROM bets'],
  [
    'write the ledger',
    `INSERT INTO score_ledger (player_id, bet_id, event_id, type, amount)
     VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'CREDIT', 1)`,
  ],
  ['update the ledger', 'UPDATE score_ledger SET amount = 0'],
  ['delete from the ledger', 'DELETE FROM score_ledger'],
  [
    'register an event in the inbox',
    `INSERT INTO processed_events (event_id, event_type, payload_hash, bet_id, bet_version)
     VALUES (gen_random_uuid(), 'bet.settled', repeat('a', 64), gen_random_uuid(), 1)`,
  ],
  ['delete from the inbox', 'DELETE FROM processed_events'],
  ['change a player score', 'UPDATE player_scores SET total_score = 1000000'],
  ['delete a player score', 'DELETE FROM player_scores'],
  // Регистрация создаёт только нулевую строку: счёт и время задаёт DEFAULT (DEC-074).
  [
    'insert a player score with points',
    'INSERT INTO player_scores (player_id, total_score) VALUES (gen_random_uuid(), 1000000)',
  ],
  [
    'insert a player score with its own time',
    `INSERT INTO player_scores (player_id, updated_at) VALUES (gen_random_uuid(), NOW() - interval '1 day')`,
  ],
  [
    'create a rate snapshot',
    `INSERT INTO currency_rate_snapshots (rate_config_version, currency, rate_to_usd, effective_from)
     VALUES ('intruder', 'EUR', 1, NOW())`,
  ],
  ['delete a user', 'DELETE FROM users'],
  ['delete a session', 'DELETE FROM auth_sessions'],
  ['delete a refresh token', 'DELETE FROM refresh_tokens'],
  ['delete a diagnostic record', 'DELETE FROM event_diagnostics'],
  ['update the audit log', "UPDATE admin_audit_log SET action = 'changed'"],
  ['truncate the rate limit counters', 'TRUNCATE rate_limit_counters'],
  ['truncate the login attempts', 'TRUNCATE login_attempts'],
];

function withCredentials(url: string, user: string, password: string): string {
  const parsed = new URL(url);
  parsed.username = user;
  parsed.password = password;
  return parsed.toString();
}

/** Права роли на таблицы схемы public: { таблица: [привилегии по алфавиту] }. */
async function tablePrivileges(client: Client, role: string): Promise<Record<string, string[]>> {
  const result = await client.query<{ table: string; privileges: string[] }>(
    `SELECT c.relname AS table, array_agg(p.privilege ORDER BY p.privilege) AS privileges
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN unnest($2::text[]) AS p(privilege)
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND has_table_privilege($1, c.oid, p.privilege)
     GROUP BY c.relname`,
    [role, PRIVILEGES],
  );
  return Object.fromEntries(result.rows.map((row) => [row.table, row.privileges]));
}

/** Выполняет сценарий в транзакции и откатывает её: проверяются права, а не данные. */
async function inRolledBackTransaction(
  client: Client,
  scenario: (client: Client) => Promise<void>,
): Promise<void> {
  await client.query('BEGIN');
  try {
    await scenario(client);
  } finally {
    await client.query('ROLLBACK');
  }
}

/**
 * §31.4: API и Worker входят в PostgreSQL разными пользователями с минимальными правами.
 * Проверяются права ролей из миграции и реальные сессии пользователей, входящих в эти роли;
 * код приложения не используется — права не зависят от того, что код делает сейчас.
 */
describe('Database roles of the API and the Worker', () => {
  const url = process.env.DATABASE_URL ?? '';
  // Имена и пароли одноразовые: роли общие для кластера тестовой базы.
  const suffix = randomBytes(4).toString('hex');
  const apiLogin = `tournament_api_test_${suffix}`;
  const workerLogin = `tournament_worker_test_${suffix}`;
  const password = randomBytes(16).toString('hex');
  // Игрок для сценария Worker-а: создаёт владелец схемы, как регистрация в API.
  const playerId = randomUUID();
  let owner: Client;
  let api: Client;
  let worker: Client;

  beforeAll(async () => {
    owner = new Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE ROLE ${apiLogin} LOGIN PASSWORD '${password}' IN ROLE ${API_ROLE}`);
    await owner.query(
      `CREATE ROLE ${workerLogin} LOGIN PASSWORD '${password}' IN ROLE ${WORKER_ROLE}`,
    );
    await owner.query(
      `INSERT INTO users (id, email, password_hash) VALUES ($1::uuid, $2, 'not-a-real-hash')`,
      [playerId, `${playerId}@test.example`],
    );
    await owner.query(
      `INSERT INTO player_scores (player_id, total_score, updated_at) VALUES ($1::uuid, 0, NOW())`,
      [playerId],
    );

    api = new Client({ connectionString: withCredentials(url, apiLogin, password) });
    worker = new Client({ connectionString: withCredentials(url, workerLogin, password) });
    await Promise.all([api.connect(), worker.connect()]);
  });

  afterAll(async () => {
    await Promise.all([api?.end(), worker?.end()]);
    if (owner) {
      await owner.query('DELETE FROM player_scores WHERE player_id = $1::uuid', [playerId]);
      await owner.query('DELETE FROM users WHERE id = $1::uuid', [playerId]);
      await owner.query(`DROP ROLE IF EXISTS ${apiLogin}`);
      await owner.query(`DROP ROLE IF EXISTS ${workerLogin}`);
      await owner.end();
    }
  });

  describe('roles created by the migration', () => {
    it.each([API_ROLE, WORKER_ROLE])(
      '%s cannot log in and has no superuser, DDL or role management rights',
      async (role) => {
        const result = await owner.query(
          `SELECT rolcanlogin AS login, rolsuper AS superuser, rolcreatedb AS createdb,
                  rolcreaterole AS createrole, rolbypassrls AS bypassrls,
                  has_schema_privilege(rolname, 'public', 'USAGE') AS schema_usage,
                  has_schema_privilege(rolname, 'public', 'CREATE') AS schema_create,
                  has_database_privilege(rolname, current_database(), 'CREATE') AS database_create
           FROM pg_roles WHERE rolname = $1`,
          [role],
        );
        expect(result.rows).toEqual([
          {
            login: false,
            superuser: false,
            createdb: false,
            createrole: false,
            bypassrls: false,
            schema_usage: true,
            schema_create: false,
            database_create: false,
          },
        ]);
      },
    );

    it('gives the API exactly the table privileges of the migration', async () => {
      await expect(tablePrivileges(owner, API_ROLE)).resolves.toEqual(API_PRIVILEGES);
    });

    it('lets the API insert only player_id into player_scores (zero row, DEC-074)', async () => {
      const columns = await owner.query<{ column: string; insert: boolean; update: boolean }>(
        `SELECT a.attname AS column,
                has_column_privilege($1, 'player_scores', a.attname, 'INSERT') AS insert,
                has_column_privilege($1, 'player_scores', a.attname, 'UPDATE') AS update
         FROM pg_attribute a
         WHERE a.attrelid = 'player_scores'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY a.attname`,
        [API_ROLE],
      );

      expect(columns.rows).toEqual([
        { column: 'player_id', insert: true, update: false },
        { column: 'total_score', insert: false, update: false },
        { column: 'updated_at', insert: false, update: false },
      ]);
    });

    it('gives the Worker exactly the table privileges of the migration', async () => {
      await expect(tablePrivileges(owner, WORKER_ROLE)).resolves.toEqual(WORKER_PRIVILEGES);
    });

    it('leaves the shared role of v1.0 without table privileges', async () => {
      await expect(tablePrivileges(owner, LEGACY_ROLE)).resolves.toEqual({});
    });
  });

  describe('Worker session', () => {
    it('logs in as a member of the Worker role only', async () => {
      const result = await worker.query(
        `SELECT current_user AS user, pg_has_role(current_user, $1, 'MEMBER') AS worker,
                pg_has_role(current_user, $2, 'MEMBER') AS api
         FROM pg_roles WHERE rolname = current_user`,
        [WORKER_ROLE, API_ROLE],
      );
      expect(result.rows).toEqual([{ user: workerLogin, worker: true, api: false }]);
    });

    it('processes an event: snapshot, bet, inbox, ledger, score, diagnostics, audit', async () => {
      const betId = randomUUID();
      const eventId = randomUUID();
      const rateVersion = `privileges-${suffix}`;

      await inRolledBackTransaction(worker, async (session) => {
        await expect(
          session.query('SELECT id FROM users WHERE id = $1::uuid', [playerId]),
        ).resolves.toMatchObject({ rowCount: 1 });
        await session.query(
          `INSERT INTO currency_rate_snapshots (rate_config_version, currency, rate_to_usd, effective_from)
           VALUES ($1, 'EUR', 1.08, NOW())`,
          [rateVersion],
        );
        await session.query(
          `INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, exchange_rate_usd,
                             rate_config_version, score_awarded, status, bet_version, settled_at)
           VALUES ($1::uuid, $2::uuid, 'EUR', 10, 100, 1.08, $3, 108, 'SETTLED', 1, NOW())`,
          [betId, playerId, rateVersion],
        );
        await session.query(
          `INSERT INTO processed_events (event_id, event_type, payload_hash, bet_id, bet_version)
           VALUES ($1::uuid, 'bet.settled', repeat('a', 64), $2::uuid, 1)`,
          [eventId, betId],
        );
        await session.query(
          `INSERT INTO score_ledger (player_id, bet_id, event_id, type, amount)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'CREDIT', 108)`,
          [playerId, betId, eventId],
        );
        await expect(
          session.query(
            `UPDATE player_scores SET total_score = total_score + 108, updated_at = NOW()
             WHERE player_id = $1::uuid`,
            [playerId],
          ),
        ).resolves.toMatchObject({ rowCount: 1 });
        await expect(
          session.query(
            `UPDATE bets SET status = 'ROLLED_BACK', bet_version = 2, updated_at = NOW()
             WHERE bet_id = $1::uuid`,
            [betId],
          ),
        ).resolves.toMatchObject({ rowCount: 1 });
        const diagnostic = await session.query<{ id: string }>(
          `INSERT INTO event_diagnostics (event_id, stage) VALUES ($1::uuid, 'PROCESSING_SUCCEEDED')
           RETURNING id`,
          [eventId],
        );
        // Retention диагностики (§24.5) — единственный DELETE Worker-а.
        await expect(
          session.query('DELETE FROM event_diagnostics WHERE id = $1::uuid', [
            diagnostic.rows[0]?.id,
          ]),
        ).resolves.toMatchObject({ rowCount: 1 });
        await session.query(
          `INSERT INTO admin_audit_log (actor, action, target) VALUES ('worker', 'privileges-test', $1)`,
          [betId],
        );
      });
    });

    it.each([...FORBIDDEN_FOR_WORKER, ...FORBIDDEN_FOR_BOTH])('cannot %s', async (_, statement) => {
      await expect(worker.query(statement)).rejects.toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
      });
    });
  });

  describe('API session', () => {
    it('logs in as a member of the API role only', async () => {
      const result = await api.query(
        `SELECT current_user AS user, pg_has_role(current_user, $1, 'MEMBER') AS api,
                pg_has_role(current_user, $2, 'MEMBER') AS worker
         FROM pg_roles WHERE rolname = current_user`,
        [API_ROLE, WORKER_ROLE],
      );
      expect(result.rows).toEqual([{ user: apiLogin, api: true, worker: false }]);
    });

    it('registers a user with a zero score, manages sessions and writes the audit log', async () => {
      await inRolledBackTransaction(api, async (session) => {
        const user = await session.query<{ id: string }>(
          `INSERT INTO users (email, password_hash) VALUES ($1, 'not-a-real-hash') RETURNING id`,
          [`api-${suffix}@test.example`],
        );
        const userId = user.rows[0]?.id;
        // Только player_id: счёт 0 и время — DEFAULT колонок.
        const score = await session.query<{ total_score: string; fresh: boolean }>(
          `INSERT INTO player_scores (player_id) VALUES ($1::uuid)
           RETURNING total_score::text, updated_at > NOW() - interval '1 minute' AS fresh`,
          [userId],
        );
        expect(score.rows).toEqual([{ total_score: '0.000000', fresh: true }]);
        const sessionRow = await session.query<{ id: string }>(
          `INSERT INTO auth_sessions (user_id, expires_at) VALUES ($1::uuid, NOW() + interval '1 day')
           RETURNING id`,
          [userId],
        );
        const sessionId = sessionRow.rows[0]?.id;
        await session.query(
          `INSERT INTO refresh_tokens (session_id, token_hash, family_id, expires_at)
           VALUES ($1::uuid, repeat('b', 64), gen_random_uuid(), NOW() + interval '1 day')`,
          [sessionId],
        );
        await session.query(
          'UPDATE refresh_tokens SET used_at = NOW() WHERE session_id = $1::uuid',
          [sessionId],
        );
        await session.query('UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1::uuid', [
          sessionId,
        ]);
        await session.query(
          `UPDATE users SET status = 'BLOCKED', updated_at = NOW() WHERE id = $1::uuid`,
          [userId],
        );
        await session.query(
          `INSERT INTO event_diagnostics (stage, routing_key) VALUES ('PUBLISH_ACCEPTED', 'bet.settled')`,
        );
        await session.query(
          `INSERT INTO admin_audit_log (actor_id, actor, action) VALUES ($1::uuid, 'admin', 'privileges-test')`,
          [userId],
        );
      });
    });

    it('keeps the shared rate limit and login lockout counters', async () => {
      await inRolledBackTransaction(api, async (session) => {
        const key = `privileges-${suffix}`;
        await session.query(
          `INSERT INTO rate_limit_counters (key, throttler, hits, window_expires_at, expires_at)
           VALUES ($1, 'auth', 1, NOW() + interval '1 minute', NOW() + interval '1 minute')
           ON CONFLICT (key, throttler) DO UPDATE SET hits = rate_limit_counters.hits + 1`,
          [key],
        );
        await expect(
          session.query(
            `UPDATE rate_limit_counters SET hits = hits + 1 WHERE key = $1 RETURNING hits`,
            [key],
          ),
        ).resolves.toMatchObject({ rows: [{ hits: 2 }] });
        await expect(
          session.query('DELETE FROM rate_limit_counters WHERE key = $1', [key]),
        ).resolves.toMatchObject({ rowCount: 1 });

        const hash = 'c'.repeat(64);
        await session.query(
          `INSERT INTO login_attempts (attempt_key, failures, window_started_at, expires_at)
           VALUES ($1, 1, NOW(), NOW() + interval '1 minute')`,
          [hash],
        );
        await session.query(
          'UPDATE login_attempts SET failures = failures + 1 WHERE attempt_key = $1',
          [hash],
        );
        await expect(
          session.query('DELETE FROM login_attempts WHERE attempt_key = $1', [hash]),
        ).resolves.toMatchObject({ rowCount: 1 });
      });
    });

    it('reads the scoring tables for the leaderboard and the player history', async () => {
      for (const table of ['bets', 'score_ledger', 'processed_events', 'currency_rate_snapshots']) {
        await expect(api.query(`SELECT count(*) FROM ${table}`)).resolves.toMatchObject({
          rowCount: 1,
        });
      }
      await expect(
        api.query('SELECT total_score FROM player_scores WHERE player_id = $1::uuid', [playerId]),
      ).resolves.toMatchObject({ rowCount: 1 });
    });

    it.each([...FORBIDDEN_FOR_API, ...FORBIDDEN_FOR_BOTH])('cannot %s', async (_, statement) => {
      await expect(api.query(statement)).rejects.toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
      });
    });
  });
});
