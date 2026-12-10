import { sign } from 'jsonwebtoken';
import type { Response } from 'supertest';

import { BrokerProbe } from '../support/broker';
import { resetDatabase } from '../support/database';
import { createE2eApp, type E2eApp } from '../support/e2e';
import { uuid } from '../support/events';
import {
  CSRF_HEADERS,
  type HttpAgent,
  loginViaHttp,
  REFRESH_COOKIE,
  refreshCookieOf,
  refreshViaHttp,
  registerViaHttp,
  TEST_PASSWORD,
  uniqueEmail,
} from '../support/iam';
import { metricValue } from '../support/metrics';
import { type AppConfig, appConfig } from '../../apps/api/src/config/configuration';
import type { PrismaService } from '../../apps/api/src/infrastructure/database/prisma.service';
import { AccessTokenService } from '../../apps/api/src/modules/auth/access-token.service';
import { PasswordHasher } from '../../apps/api/src/modules/auth/password-hasher.service';
import { UsersService } from '../../apps/api/src/modules/users/users.service';

/**
 * Счётчики rate limit и блокировки входа живут в PostgreSQL и общие для всех экземпляров API
 * (§23.11): тесты начинают с пустых таблиц, иначе счётчики одного теста (и блокировка адреса
 * 127.0.0.1) переходили бы в следующие.
 */
async function resetRateLimits(prisma: PrismaService): Promise<void> {
  await prisma.$executeRaw`TRUNCATE rate_limit_counters, login_attempts`;
}

/**
 * Адрес клиента за доверенным прокси (TRUST_PROXY): у каждого вызова свой, из диапазона
 * 198.18.0.0/15 (RFC 2544, для тестов). Свой адрес — свой счётчик rate limit.
 */
let lastClientIp = 0;
function clientIp(): string {
  lastClientIp += 1;
  return `198.18.${(lastClientIp >> 8) & 0xff}.${lastClientIp & 0xff}`;
}

/** POST /api/v1/auth/login с неверным паролем от имени клиента `ip` (X-Forwarded-For). */
function failedLogin(http: HttpAgent, ip: string, email = uniqueEmail()) {
  return http
    .post('/api/v1/auth/login')
    .set('X-Forwarded-For', ip)
    .send({ email, password: 'wrong password!!' });
}

const statusesOf = (responses: Response[]): number[] =>
  responses.map((response) => response.status);

/** §23.5–23.12, §24.4: регистрация, вход, ротация refresh token, RBAC и dev-tools по HTTP. */
describe('Auth API', () => {
  let e2e: E2eApp;
  let broker: BrokerProbe;

  beforeAll(async () => {
    broker = await BrokerProbe.open();
    await broker.purgeAll();
    e2e = await createE2eApp({ waitForConsumers: false });
  });

  afterAll(async () => {
    if (e2e) {
      await resetRateLimits(e2e.prisma);
    }
    await e2e?.close();
    await broker?.close();
  });

  beforeEach(async () => {
    await resetDatabase(e2e.prisma);
    await resetRateLimits(e2e.prisma);
  });

  /** Администратор создаётся только сервисом (в production — CLI create-admin). */
  async function adminSession() {
    const email = uniqueEmail('admin');
    const passwordHash = await e2e.api.get(PasswordHasher).hash(TEST_PASSWORD);
    await e2e.api.get(UsersService).createAdmin({ email, passwordHash });
    return loginViaHttp(e2e.http, email);
  }

  describe('register', () => {
    it('returns the user and an access token; the refresh token only in an HttpOnly cookie', async () => {
      const email = uniqueEmail();
      const response = await e2e.http
        .post('/api/v1/auth/register')
        .send({ email: `  ${email.toUpperCase()} `, password: TEST_PASSWORD });

      expect(response.status).toBe(201);
      expect(response.body).toEqual({
        user: { id: expect.any(String) as string, email, role: 'PLAYER' },
        accessToken: expect.any(String) as string,
        expiresIn: 900,
      });
      expect(response.headers['cache-control']).toBe('no-store');
      const cookie = (response.headers['set-cookie'] as unknown as string[]).find((value) =>
        value.startsWith(`${REFRESH_COOKIE}=`),
      );
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/Path=\/api\/v1\/auth/);
      expect(cookie).toMatch(/SameSite=Lax/i);
      const refreshToken = refreshCookieOf(response) as string;
      expect(JSON.stringify(response.body)).not.toContain(refreshToken);
    });

    it('answers 409 EMAIL_ALREADY_REGISTERED for a taken email', async () => {
      const { email } = await registerViaHttp(e2e.http);

      const response = await e2e.http
        .post('/api/v1/auth/register')
        .send({ email, password: TEST_PASSWORD });

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: 'EMAIL_ALREADY_REGISTERED', details: [] });
    });

    it.each([
      [
        { email: 'not-an-email', password: TEST_PASSWORD },
        { field: 'email', reason: 'IS_EMAIL' },
      ],
      [
        { email: uniqueEmail(), password: 'short' },
        { field: 'password', reason: 'MIN_LENGTH' },
      ],
      [
        { email: uniqueEmail(), password: TEST_PASSWORD, role: 'ADMIN' },
        { field: 'role', reason: 'UNKNOWN_FIELD' },
      ],
    ])('answers 400 VALIDATION_ERROR for %p', async (body, detail) => {
      const response = await e2e.http.post('/api/v1/auth/register').send(body);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect((response.body as { details: unknown[] }).details).toContainEqual(detail);
    });

    it('answers 413 PAYLOAD_TOO_LARGE for an oversized body', async () => {
      const response = await e2e.http
        .post('/api/v1/auth/register')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ email: uniqueEmail(), password: 'x'.repeat(200_000) }));

      expect(response.status).toBe(413);
      expect(response.body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    });
  });

  describe('login', () => {
    it('gives the same neutral answer for a wrong password and an unknown email', async () => {
      const { email } = await registerViaHttp(e2e.http);

      const wrong = await e2e.http
        .post('/api/v1/auth/login')
        .send({ email, password: 'wrong password!!' });
      const unknown = await e2e.http
        .post('/api/v1/auth/login')
        .send({ email: uniqueEmail(), password: TEST_PASSWORD });

      for (const response of [wrong, unknown]) {
        expect(response.status).toBe(401);
        expect(response.body).toMatchObject({
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email or password',
        });
        expect(response.headers['set-cookie']).toBeUndefined();
      }
    });

    it('does not sign the browser in from a foreign site (login CSRF, §23.8)', async () => {
      const session = await registerViaHttp(e2e.http);

      // HTML-форма чужого сайта: urlencoded, без preflight — 415 до разбора тела.
      const form = await e2e.http
        .post('/api/v1/auth/login')
        .set('Origin', 'https://attacker.example')
        .type('form')
        .send({ email: session.email, password: TEST_PASSWORD });
      expect(form.status).toBe(415);
      expect(form.body).toMatchObject({
        code: 'UNSUPPORTED_MEDIA_TYPE',
        requestId: form.headers['x-request-id'] as string,
      });

      // JSON с чужого Origin: браузер без CORS его не отправит, но и сервер его не примет.
      const json = await e2e.http
        .post('/api/v1/auth/login')
        .set('Origin', 'https://attacker.example')
        .send({ email: session.email, password: TEST_PASSWORD });
      expect(json.status).toBe(403);
      expect(json.body).toMatchObject({ code: 'CSRF_REJECTED' });

      for (const response of [form, json]) {
        expect(response.headers['set-cookie']).toBeUndefined();
      }
      // Новых сессий нет: есть только сессия регистрации.
      const sessions = await e2e.prisma.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*) AS count FROM auth_sessions WHERE user_id = ${session.userId}::uuid
      `;
      expect(sessions[0]?.count).toBe(1n);
    });

    it('locks the email on this address after AUTH_LOGIN_MAX_FAILURES failures', async () => {
      const { email } = await registerViaHttp(e2e.http);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await e2e.http.post('/api/v1/auth/login').send({ email, password: 'wrong password!!' });
      }

      const response = await e2e.http
        .post('/api/v1/auth/login')
        .send({ email, password: TEST_PASSWORD });

      expect(response.status).toBe(429);
      expect(response.body).toMatchObject({ code: 'LOGIN_TEMPORARILY_LOCKED' });
      expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
    });
  });

  describe('me', () => {
    it('returns the current user for a valid access token', async () => {
      const session = await registerViaHttp(e2e.http);

      const response = await e2e.http
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${session.accessToken}`)
        .expect(200);

      expect(response.body).toEqual({
        id: session.userId,
        email: session.email,
        role: 'PLAYER',
        status: 'ACTIVE',
        createdAt: expect.any(String) as string,
      });
    });

    it('answers 401 without a token', async () => {
      const response = await e2e.http.get('/api/v1/auth/me');

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'AUTHENTICATION_REQUIRED' });
    });
  });

  describe('refresh', () => {
    it('rotates the refresh token and detects reuse of the old one', async () => {
      const session = await registerViaHttp(e2e.http);

      const rotated = await refreshViaHttp(e2e.http, session.refreshToken).expect(200);
      const next = refreshCookieOf(rotated) as string;
      expect(next).toBeDefined();
      expect(next).not.toBe(session.refreshToken);

      const reused = await refreshViaHttp(e2e.http, session.refreshToken);
      expect(reused.status).toBe(401);
      expect(reused.body).toMatchObject({ code: 'REFRESH_TOKEN_REUSED' });

      // Вся family отозвана: новый токен тоже недействителен.
      const afterReuse = await refreshViaHttp(e2e.http, next);
      expect(afterReuse.status).toBe(401);
      expect(afterReuse.body).toMatchObject({ code: 'INVALID_REFRESH_TOKEN' });
      expect(metricValue(await e2e.metrics(), 'auth_refresh_reuse_detected_total')).toBe(1);
    });

    it('requires the CSRF header and an allowed Origin', async () => {
      const session = await registerViaHttp(e2e.http);

      const withoutHeader = await e2e.http
        .post('/api/v1/auth/refresh')
        .set('Cookie', `${REFRESH_COOKIE}=${session.refreshToken}`);
      const foreignOrigin = await refreshViaHttp(e2e.http, session.refreshToken).set(
        'Origin',
        'https://evil.example.com',
      );

      for (const response of [withoutHeader, foreignOrigin]) {
        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({ code: 'CSRF_REJECTED' });
      }
      // Отклонённый запрос не тратит токен.
      await refreshViaHttp(e2e.http, session.refreshToken)
        .set('Origin', 'http://localhost:5173')
        .expect(200);
    });

    it('answers 401 INVALID_REFRESH_TOKEN without a cookie', async () => {
      const response = await e2e.http.post('/api/v1/auth/refresh').set(CSRF_HEADERS);

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'INVALID_REFRESH_TOKEN' });
    });
  });

  describe('logout', () => {
    it('revokes the current session and clears the cookie', async () => {
      const session = await registerViaHttp(e2e.http);

      const response = await e2e.http
        .post('/api/v1/auth/logout')
        .set(CSRF_HEADERS)
        .set('Cookie', `${REFRESH_COOKIE}=${session.refreshToken}`)
        .expect(204);

      expect(String(response.headers['set-cookie'])).toMatch(
        new RegExp(`${REFRESH_COOKIE}=;.*Expires=Thu, 01 Jan 1970`),
      );
      await refreshViaHttp(e2e.http, session.refreshToken).expect(401);
    });

    it('revokes every session with logout-all', async () => {
      const first = await registerViaHttp(e2e.http);
      const second = await loginViaHttp(e2e.http, first.email);

      await e2e.http
        .post('/api/v1/auth/logout-all')
        .set('Authorization', `Bearer ${first.accessToken}`)
        .expect(204);

      await refreshViaHttp(e2e.http, first.refreshToken).expect(401);
      await refreshViaHttp(e2e.http, second.refreshToken).expect(401);
    });
  });

  describe('access token revocation (§23.12)', () => {
    const me = (token: string) =>
      e2e.http.get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`);
    const leaderboard = (token: string) =>
      e2e.http.get('/api/v1/leaderboard').set('Authorization', `Bearer ${token}`);
    const devToolsUsers = (token: string) =>
      e2e.http.get('/api/v1/dev-tools/users').set('Authorization', `Bearer ${token}`);
    const denied = async (reason: string): Promise<number> =>
      metricValue(await e2e.metrics(), 'auth_access_denied_total', { reason }) ?? 0;

    it('rejects the access token of a session right after logout', async () => {
      const session = await registerViaHttp(e2e.http);
      await me(session.accessToken).expect(200);
      await leaderboard(session.accessToken).expect(200);
      const before = await denied('session_revoked');

      await e2e.http
        .post('/api/v1/auth/logout')
        .set(CSRF_HEADERS)
        .set('Cookie', `${REFRESH_COOKIE}=${session.refreshToken}`)
        .expect(204);

      for (const response of [
        await me(session.accessToken),
        await leaderboard(session.accessToken),
      ]) {
        expect(response.status).toBe(401);
        expect(response.body).toMatchObject({
          statusCode: 401,
          code: 'SESSION_REVOKED',
          details: [],
        });
      }
      expect(await denied('session_revoked')).toBe(before + 2);
    });

    it('rejects the access tokens of every session after logout-all', async () => {
      const first = await registerViaHttp(e2e.http);
      const second = await loginViaHttp(e2e.http, first.email);
      await leaderboard(second.accessToken).expect(200);

      await e2e.http
        .post('/api/v1/auth/logout-all')
        .set('Authorization', `Bearer ${first.accessToken}`)
        .expect(204);

      for (const token of [first.accessToken, second.accessToken]) {
        const response = await leaderboard(token);
        expect(response.status).toBe(401);
        expect(response.body).toMatchObject({ code: 'SESSION_REVOKED' });
      }
      // Новый вход — новая сессия: её токен действует.
      const again = await loginViaHttp(e2e.http, first.email);
      await leaderboard(again.accessToken).expect(200);
    });

    it('answers 403 ACCOUNT_BLOCKED to a blocked player at once, on the leaderboard too', async () => {
      const admin = await adminSession();
      const player = await registerViaHttp(e2e.http);
      await leaderboard(player.accessToken).expect(200);

      await e2e.http
        .post(`/api/v1/admin/users/${player.userId}/block`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ reason: 'Abuse report' })
        .expect(200);

      for (const response of [
        await leaderboard(player.accessToken),
        await me(player.accessToken),
      ]) {
        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({ code: 'ACCOUNT_BLOCKED' });
      }
    });

    it('answers 403 ACCOUNT_BLOCKED to a blocked administrator on read-only dev-tools', async () => {
      const admin = await adminSession();
      const other = await adminSession();
      await devToolsUsers(other.accessToken).expect(200);

      await e2e.http
        .post(`/api/v1/admin/users/${other.userId}/block`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ reason: 'Compromised account' })
        .expect(200);

      const response = await devToolsUsers(other.accessToken);
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ code: 'ACCOUNT_BLOCKED' });
      await devToolsUsers(admin.accessToken).expect(200);
    });

    it('answers 403 ACCOUNT_BLOCKED when the status is changed in the database directly', async () => {
      const player = await registerViaHttp(e2e.http);

      await e2e.prisma.$executeRaw`
        UPDATE users SET status = 'BLOCKED', updated_at = NOW() WHERE id = ${player.userId}::uuid
      `;

      const response = await leaderboard(player.accessToken);
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ code: 'ACCOUNT_BLOCKED' });
    });

    it('rejects an old ADMIN token with 403 ROLE_CHANGED after a demotion in the database', async () => {
      const admin = await adminSession();
      await devToolsUsers(admin.accessToken).expect(200);

      await e2e.prisma.$executeRaw`
        UPDATE users SET role = 'PLAYER', updated_at = NOW() WHERE id = ${admin.userId}::uuid
      `;

      for (const response of [
        await devToolsUsers(admin.accessToken),
        await e2e.http
          .post(`/api/v1/admin/users/${uuid()}/block`)
          .set('Authorization', `Bearer ${admin.accessToken}`)
          .send({ reason: 'test' }),
      ]) {
        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({ code: 'ROLE_CHANGED' });
      }
      // Refresh выдаёт токен с текущей ролью: он действует, но прав ADMIN у него нет.
      const refreshed = await refreshViaHttp(e2e.http, admin.refreshToken).expect(200);
      const token = (refreshed.body as { accessToken: string }).accessToken;
      await me(token).expect(200);
      const forbidden = await devToolsUsers(token);
      expect(forbidden.status).toBe(403);
      expect(forbidden.body).toMatchObject({ code: 'FORBIDDEN' });
    });

    it('rejects a signed token without sid with 401 INVALID_ACCESS_TOKEN', async () => {
      const session = await registerViaHttp(e2e.http);
      const { auth } = e2e.api.get<AppConfig>(appConfig.KEY);
      // Формат до v1.4: подпись, iss, aud и срок верны, но токен не привязан к сессии.
      const legacy = sign({ role: 'PLAYER' }, auth.jwtSecret, {
        algorithm: 'HS256',
        issuer: auth.jwtIssuer,
        audience: auth.jwtAudience,
        subject: session.userId,
        expiresIn: 300,
        jwtid: uuid(),
      });

      const response = await leaderboard(legacy);

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'INVALID_ACCESS_TOKEN' });
    });

    it('rejects a token for a session that does not exist', async () => {
      const session = await registerViaHttp(e2e.http);
      const { token } = e2e.api
        .get(AccessTokenService)
        .issue({ id: session.userId, role: 'PLAYER', sessionId: uuid() });

      const response = await leaderboard(token);

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'INVALID_ACCESS_TOKEN' });
    });
  });

  describe('RBAC', () => {
    it('forbids a PLAYER on ADMIN endpoints', async () => {
      const player = await registerViaHttp(e2e.http);

      for (const call of [
        e2e.http.post(`/api/v1/admin/users/${player.userId}/block`).send({ reason: 'test' }),
        e2e.http.get('/api/v1/dev-tools/users'),
      ]) {
        const response = await call.set('Authorization', `Bearer ${player.accessToken}`);
        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({ code: 'FORBIDDEN' });
      }
    });

    it('lets an ADMIN block a player: sessions end, login is refused, audit is written', async () => {
      const admin = await adminSession();
      const player = await registerViaHttp(e2e.http);

      const response = await e2e.http
        .post(`/api/v1/admin/users/${player.userId}/block`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .set('X-Request-Id', 'req-block-e2e')
        .send({ reason: 'Abuse report' })
        .expect(200);

      expect(response.body).toMatchObject({ changed: true, revokedSessions: 1 });
      await refreshViaHttp(e2e.http, player.refreshToken).expect(401);
      const login = await e2e.http
        .post('/api/v1/auth/login')
        .send({ email: player.email, password: TEST_PASSWORD });
      expect(login.status).toBe(403);
      expect(login.body).toMatchObject({ code: 'ACCOUNT_BLOCKED' });
      const audit = await e2e.prisma.$queryRaw<Array<{ action: string; request_id: string }>>`
        SELECT action, request_id FROM admin_audit_log
      `;
      expect(audit).toEqual([{ action: 'user.block', request_id: 'req-block-e2e' }]);
    });

    it('requires a reason to block', async () => {
      const admin = await adminSession();

      const response = await e2e.http
        .post(`/api/v1/admin/users/${uuid()}/block`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ reason: '   ' });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: [{ field: 'reason', reason: 'REQUIRED' }],
      });
    });
  });

  describe('dev-tools', () => {
    it('lists users without password hashes for an ADMIN', async () => {
      const admin = await adminSession();
      await registerViaHttp(e2e.http);

      const response = await e2e.http
        .get('/api/v1/dev-tools/users?limit=10')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .expect(200);

      expect(response.body).toHaveLength(2);
      expect(JSON.stringify(response.body)).not.toMatch(/argon2|password/i);
    });

    it('publishes an event and returns the publish status, audited', async () => {
      const admin = await adminSession();

      const response = await e2e.http
        .post('/api/v1/dev-tools/events/settled')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ eventId: uuid(), betId: uuid(), playerId: uuid(), currency: 'USD' })
        .expect(200);

      expect(response.body).toMatchObject({
        routingKey: 'bet.settled',
        status: 'PUBLISH_ACCEPTED',
      });
      const audit = await e2e.prisma.$queryRaw<Array<{ action: string }>>`
        SELECT action FROM admin_audit_log
      `;
      expect(audit).toEqual([{ action: 'dev_tools.publish' }]);
    });

    it('rejects a batch above DEV_TOOLS_BATCH_MAX', async () => {
      const admin = await adminSession();
      const events = Array.from({ length: 101 }, () => ({ type: 'bet.settled', payload: {} }));

      const response = await e2e.http
        .post('/api/v1/dev-tools/events/batch')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ events });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        details: [{ field: 'events', reason: 'ARRAY_MAX_SIZE' }],
      });
    });

    it('answers 404 to everyone when dev-tools are disabled', async () => {
      const closed = await createE2eApp({
        apiEnv: { DEV_TOOLS_ENABLED: 'false' },
        waitForConsumers: false,
      });
      try {
        const response = await closed.http.get('/api/v1/dev-tools/users');
        expect(response.status).toBe(404);
        expect(response.body).toMatchObject({ code: 'NOT_FOUND' });
      } finally {
        await closed.close();
      }
    });
  });

  it('limits register, login and refresh per IP with 429 RATE_LIMITED', async () => {
    const limited = await createE2eApp({
      apiEnv: { AUTH_RATE_LIMIT_MAX_ATTEMPTS: '2' },
      waitForConsumers: false,
    });
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await limited.http.post('/api/v1/auth/login').send({ email: uniqueEmail(), password: 'x' });
      }
      const response = await limited.http
        .post('/api/v1/auth/login')
        .send({ email: uniqueEmail(), password: 'x' });

      expect(response.status).toBe(429);
      expect(response.body).toMatchObject({ code: 'RATE_LIMITED' });
      expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
      expect(
        metricValue(await limited.metrics(), 'auth_rate_limit_hits_total', { endpoint: 'login' }),
      ).toBe(1);
    } finally {
      await limited.close();
      // Адрес 127.0.0.1 заблокирован на login в общей таблице: остальные тесты начинают с чистой.
      await resetRateLimits(e2e.prisma);
    }
  });

  /**
   * §23.11: два экземпляра API на одной базе — один лимит на клиента. Оба доверяют loopback-прокси
   * (TRUST_PROXY=loopback): адрес клиента — из X-Forwarded-For, у каждого теста свои адреса.
   */
  describe('rate limits shared by API instances', () => {
    const LIMIT = 4;
    let instances: [E2eApp, E2eApp];

    beforeAll(async () => {
      const options = {
        // Блокировка входа — после 2 неудач: её можно включить и проверить на обоих экземплярах
        // одним клиентом в пределах лимита LIMIT запросов с адреса.
        apiEnv: {
          AUTH_RATE_LIMIT_MAX_ATTEMPTS: String(LIMIT),
          AUTH_LOGIN_MAX_FAILURES: '2',
          TRUST_PROXY: 'loopback',
        },
        waitForConsumers: false,
      };
      const a = await createE2eApp(options);
      try {
        instances = [a, await createE2eApp(options)];
      } catch (error) {
        await a.close();
        throw error;
      }
    });

    afterAll(async () => {
      for (const instance of instances ?? []) {
        await instance.close();
      }
    });

    it('sums the requests of one client to both instances', async () => {
      const [a, b] = instances;
      const ip = clientIp();
      const before = metricValue(await b.metrics(), 'auth_rate_limit_hits_total', {
        endpoint: 'login',
      });

      const allowed = [
        await failedLogin(a.http, ip),
        await failedLogin(b.http, ip),
        await failedLogin(a.http, ip),
        await failedLogin(b.http, ip),
      ];
      const rejected = await failedLogin(b.http, ip);

      // По отдельности каждый экземпляр видел 2 запроса из лимита 4 — вместе 4.
      expect(statusesOf(allowed)).toEqual([401, 401, 401, 401]);
      expect(rejected.status).toBe(429);
      expect(rejected.body).toMatchObject({ code: 'RATE_LIMITED' });
      expect(Number(rejected.headers['retry-after'])).toBeGreaterThan(0);
      expect(
        metricValue(await b.metrics(), 'auth_rate_limit_hits_total', { endpoint: 'login' }),
      ).toBe((before ?? 0) + 1);
      // Блокировку, включённую одним экземпляром, соблюдает и другой.
      expect((await failedLogin(a.http, ip)).status).toBe(429);
      // Другой клиент за тем же прокси не затронут.
      expect((await failedLogin(a.http, clientIp())).status).toBe(401);
    });

    it('never lets parallel requests of one client through above the limit', async () => {
      const [a, b] = instances;
      const ip = clientIp();

      const responses = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          failedLogin(index % 2 === 0 ? a.http : b.http, ip),
        ),
      );

      const statuses = statusesOf(responses);
      expect(statuses.filter((status) => status !== 429)).toHaveLength(LIMIT);
      expect(statuses.filter((status) => status === 429)).toHaveLength(12 - LIMIT);
    });

    it('shares the lockout of an email on one address between instances, the owner stays open', async () => {
      const [a, b] = instances;
      const owner = clientIp();
      const attacker = clientIp();
      const { email } = await registerViaHttp(a.http, { headers: { 'X-Forwarded-For': owner } });
      // Две неудачи с одного адреса — по одной на каждом экземпляре.
      for (const http of [a.http, b.http]) {
        expect((await failedLogin(http, attacker, email)).status).toBe(401);
      }
      const login = (http: HttpAgent, ip: string) =>
        http
          .post('/api/v1/auth/login')
          .set('X-Forwarded-For', ip)
          .send({ email, password: TEST_PASSWORD });

      // Адрес, с которого подбирали пароль, закрыт на обоих экземплярах — даже с верным паролем.
      for (const http of [a.http, b.http]) {
        const response = await login(http, attacker);
        expect(response.status).toBe(429);
        expect(response.body).toMatchObject({ code: 'LOGIN_TEMPORARILY_LOCKED' });
        expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
      }
      // Владелец со своего адреса входит (§23.11): чужие неудачи его не блокируют.
      expect((await login(b.http, owner)).status).toBe(200);
    });

    it('takes the client IP of sessions from X-Forwarded-For of the trusted proxy', async () => {
      const [a] = instances;
      const ip = clientIp();

      const session = await registerViaHttp(a.http, { headers: { 'X-Forwarded-For': ip } });

      const rows = await a.prisma.$queryRaw<Array<{ ip: string }>>`
        SELECT host(ip_address) AS ip FROM auth_sessions WHERE user_id = ${session.userId}::uuid
      `;
      expect(rows).toEqual([{ ip }]);
    });
  });

  it('ignores X-Forwarded-For without TRUST_PROXY: the client cannot pick its own IP', async () => {
    const untrusted = await createE2eApp({
      apiEnv: { AUTH_RATE_LIMIT_MAX_ATTEMPTS: '2', AUTH_RATE_LIMIT_TTL_SECONDS: '5' },
      waitForConsumers: false,
    });
    try {
      const ip = clientIp();
      const session = await registerViaHttp(untrusted.http, { headers: { 'X-Forwarded-For': ip } });
      const rows = await untrusted.prisma.$queryRaw<Array<{ ip: string }>>`
        SELECT host(ip_address) AS ip FROM auth_sessions WHERE user_id = ${session.userId}::uuid
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.ip).not.toBe(ip);

      // Каждый запрос — с «новым» X-Forwarded-For, но счётчик один: адрес соединения.
      const responses = [
        await failedLogin(untrusted.http, clientIp()),
        await failedLogin(untrusted.http, clientIp()),
        await failedLogin(untrusted.http, clientIp()),
      ];
      expect(statusesOf(responses)).toEqual([401, 401, 429]);
    } finally {
      await untrusted.close();
      await resetRateLimits(e2e.prisma);
    }
  });

  it('never writes passwords or tokens to the logs', async () => {
    e2e.logs.clear();
    const session = await registerViaHttp(e2e.http);
    const rotated = await refreshViaHttp(e2e.http, session.refreshToken).expect(200);
    await e2e.http
      .post('/api/v1/auth/login')
      .send({ email: session.email, password: 'wrong password!!' })
      .expect(401);

    const logged = e2e.logs.raw.join('\n');
    for (const secret of [
      TEST_PASSWORD,
      'wrong password!!',
      session.refreshToken,
      session.accessToken,
      refreshCookieOf(rotated) as string,
    ]) {
      expect(logged).not.toContain(secret);
    }
  });
});
