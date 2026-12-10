import { BrokerProbe } from '../support/broker';
import { resetDatabase } from '../support/database';
import { createE2eApp, type E2eApp } from '../support/e2e';
import { uuid } from '../support/events';
import {
  CSRF_HEADERS,
  loginViaHttp,
  REFRESH_COOKIE,
  refreshCookieOf,
  refreshViaHttp,
  registerViaHttp,
  TEST_PASSWORD,
  uniqueEmail,
} from '../support/iam';
import { metricValue } from '../support/metrics';
import { PasswordHasher } from '../../apps/api/src/modules/auth/password-hasher.service';
import { UsersService } from '../../apps/api/src/modules/users/users.service';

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
    await e2e?.close();
    await broker?.close();
  });

  beforeEach(async () => {
    await resetDatabase(e2e.prisma);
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

    it('locks the email after AUTH_LOGIN_MAX_FAILURES failures', async () => {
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
