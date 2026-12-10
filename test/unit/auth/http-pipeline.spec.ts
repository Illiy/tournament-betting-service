import type { Server } from 'node:http';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { sign } from 'jsonwebtoken';
import type { PinoLogger } from 'nestjs-pino';
import request from 'supertest';

import { AppModule } from '../../../apps/api/src/app.module';
import { appConfig } from '../../../apps/api/src/config/configuration';
import type { PrismaService } from '../../../apps/api/src/infrastructure/database/prisma.service';
import { MetricsServer } from '../../../apps/api/src/infrastructure/metrics/metrics.server';
import { MetricsService } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import { RabbitMQService } from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import { configureApp } from '../../../apps/api/src/main';
import {
  type AccessSessionState,
  AccessSessionVerifier,
} from '../../../apps/api/src/modules/auth/access-session.verifier';
import { AccessTokenService } from '../../../apps/api/src/modules/auth/access-token.service';
import { AuthMetrics } from '../../../apps/api/src/modules/auth/auth.metrics';
import { AuthService } from '../../../apps/api/src/modules/auth/auth.service';
import { PostgresThrottlerStorage } from '../../../apps/api/src/modules/auth/postgres-throttler.storage';
import { DevToolsService } from '../../../apps/api/src/modules/dev-tools/dev-tools.service';
import { LeaderboardService } from '../../../apps/api/src/modules/leaderboard/leaderboard.service';
import { UsersService } from '../../../apps/api/src/modules/users/users.service';
import { logCaptureModule } from '../../support/log-capture';
import { metricValue } from '../../support/metrics';
import { unitConfig } from '../../support/unit';

const PLAYER_ID = '550e8400-e29b-41d4-a716-446655440000';
const OTHER_ID = '550e8400-e29b-41d4-a716-446655440001';
const ADMIN_ID = '550e8400-e29b-41d4-a716-4466554400aa';
const SESSION_ID = '7d444840-9dc0-11d1-b245-5ffdce74fad2';
const REFRESH = 'a'.repeat(43);

const ACTIVE_PLAYER: AccessSessionState = {
  role: 'PLAYER',
  status: 'ACTIVE',
  revoked: false,
  expired: false,
};

/**
 * Состояние сессий «в базе»: настоящий AccessSessionVerifier выполняет свой запрос на этой
 * заглушке PrismaService; строка зависит от пользователя (параметр запроса `sub`).
 */
const sessionStates = new Map<string, AccessSessionState>();
const sessionQuery = jest.fn((_sql: TemplateStringsArray, ...values: unknown[]) => {
  const state = sessionStates.get(String(values[1]));
  return Promise.resolve(state ? [state] : []);
});
const sessionDatabase = { api: { $queryRaw: sessionQuery } } as unknown as PrismaService;

function resetSessionStates(): void {
  sessionStates.clear();
  for (const id of [PLAYER_ID, OTHER_ID]) {
    sessionStates.set(id, ACTIVE_PLAYER);
  }
  sessionStates.set(ADMIN_ID, { ...ACTIVE_PLAYER, role: 'ADMIN' });
}

/**
 * HTTP-конвейер API без PostgreSQL и RabbitMQ: настоящие configureApp, глобальные guards
 * (с проверкой сессии AccessSessionVerifier), ValidationPipe, CSRF, rate limit и фильтр ошибок;
 * сервисы, запрос сессии и хранилище rate limit — заглушки (§23.10, §23.12, §26.5).
 */
describe('API HTTP pipeline', () => {
  const auth = {
    register: jest.fn(),
    login: jest.fn(),
    refresh: jest.fn(),
    logout: jest.fn(),
    logoutAll: jest.fn(),
    me: jest.fn(),
  };
  const leaderboard = { getLeaderboard: jest.fn() };
  const devTools = { listUsers: jest.fn() };
  const users = { block: jest.fn(), unblock: jest.fn() };

  async function start(env: Record<string, string> = {}): Promise<INestApplication> {
    const moduleRef = await Test.createTestingModule({ imports: [logCaptureModule(), AppModule] })
      .overrideProvider(appConfig.KEY)
      .useValue(unitConfig({ SWAGGER_ENABLED: 'true', DEV_TOOLS_ENABLED: 'true', ...env }))
      .overrideProvider(MetricsServer)
      .useValue({})
      .overrideProvider(RabbitMQService)
      .useValue({ isConnected: () => false })
      .overrideProvider(AuthService)
      .useValue(auth)
      .overrideProvider(LeaderboardService)
      .useValue(leaderboard)
      .overrideProvider(DevToolsService)
      .useValue(devTools)
      .overrideProvider(UsersService)
      .useValue(users)
      // Счётчики в памяти вместо PostgreSQL: SQL хранилища проверяют integration-тесты.
      .overrideProvider(PostgresThrottlerStorage)
      .useValue(new ThrottlerStorageService())
      .overrideProvider(AccessSessionVerifier)
      .useFactory({
        factory: (metrics: AuthMetrics) =>
          new AccessSessionVerifier(sessionDatabase, metrics, {
            warn: () => undefined,
          } as unknown as PinoLogger),
        inject: [AuthMetrics],
      })
      .compile();
    const app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    return app;
  }

  let app: INestApplication;
  let tokens: AccessTokenService;

  beforeAll(async () => {
    // ConfigModule.forRoot проверяет окружение процесса при импорте AppModule.
    app = await start();
    tokens = app.get(AccessTokenService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    resetSessionStates();
  });

  const serverOf = (nest: INestApplication): Server => nest.getHttpServer() as Server;
  const http = () => request(serverOf(app));
  const bearer = (id: string, role: 'PLAYER' | 'ADMIN' = 'PLAYER') =>
    `Bearer ${tokens.issue({ id, role, sessionId: SESSION_ID }).token}`;

  it('answers 401 in the unified error format without a token', async () => {
    const response = await http().get('/api/v1/leaderboard').set('X-Request-Id', 'req-401');

    expect(response.status).toBe(401);
    expect(response.body).toEqual({
      statusCode: 401,
      code: 'AUTHENTICATION_REQUIRED',
      message: 'Authentication required',
      details: [],
      requestId: 'req-401',
    });
    expect(leaderboard.getLeaderboard).not.toHaveBeenCalled();
  });

  it('serves the leaderboard for the token subject only', async () => {
    leaderboard.getLeaderboard.mockResolvedValue({ top: [], currentPlayer: null });

    await http().get('/api/v1/leaderboard').set('Authorization', bearer(PLAYER_ID)).expect(200);
    expect(leaderboard.getLeaderboard).toHaveBeenCalledWith(PLAYER_ID);

    const spoofed = await http()
      .get('/api/v1/leaderboard')
      .set('Authorization', bearer(PLAYER_ID))
      .set('X-Player-Id', OTHER_ID);
    expect(spoofed.status).toBe(403);
    expect(spoofed.body).toMatchObject({ code: 'PLAYER_ID_MISMATCH' });
    expect(leaderboard.getLeaderboard).toHaveBeenCalledTimes(1);
  });

  describe('session check on every request (§23.12)', () => {
    it('asks the database once per request with the sid and sub of the token', async () => {
      leaderboard.getLeaderboard.mockResolvedValue({ top: [], currentPlayer: null });

      await http().get('/api/v1/leaderboard').set('Authorization', bearer(PLAYER_ID)).expect(200);
      await http().get('/api/v1/leaderboard').set('Authorization', bearer(PLAYER_ID)).expect(200);

      expect(sessionQuery).toHaveBeenCalledTimes(2);
      for (const call of sessionQuery.mock.calls) {
        expect(call.slice(1)).toEqual([SESSION_ID, PLAYER_ID]);
      }
    });

    it.each<[string, Partial<AccessSessionState>, number, string, string]>([
      ['a revoked session', { revoked: true }, 401, 'SESSION_REVOKED', 'session_revoked'],
      ['an expired session', { expired: true }, 401, 'SESSION_REVOKED', 'session_expired'],
      ['a blocked user', { status: 'BLOCKED' }, 403, 'ACCOUNT_BLOCKED', 'account_blocked'],
    ])(
      'rejects %s on the leaderboard in the unified error format',
      async (_case, change, status, code, reason) => {
        sessionStates.set(PLAYER_ID, { ...ACTIVE_PLAYER, ...change });
        const before =
          metricValue(await app.get(MetricsService).render(), 'auth_access_denied_total', {
            reason,
          }) ?? 0;

        const response = await http()
          .get('/api/v1/leaderboard')
          .set('Authorization', bearer(PLAYER_ID))
          .set('X-Request-Id', 'req-session');

        expect(response.status).toBe(status);
        expect(response.body).toEqual({
          statusCode: status,
          code,
          message: expect.any(String) as string,
          details: [],
          requestId: 'req-session',
        });
        expect(leaderboard.getLeaderboard).not.toHaveBeenCalled();
        expect(
          metricValue(await app.get(MetricsService).render(), 'auth_access_denied_total', {
            reason,
          }),
        ).toBe(before + 1);
      },
    );

    it('answers 401 INVALID_ACCESS_TOKEN for a session that does not exist', async () => {
      sessionStates.delete(PLAYER_ID);

      const response = await http()
        .get('/api/v1/leaderboard')
        .set('Authorization', bearer(PLAYER_ID));

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'INVALID_ACCESS_TOKEN' });
    });

    it('rejects an ADMIN token of a user who is a PLAYER in the database (read-only dev-tools)', async () => {
      sessionStates.set(ADMIN_ID, ACTIVE_PLAYER);

      const response = await http()
        .get('/api/v1/dev-tools/users')
        .set('Authorization', bearer(ADMIN_ID, 'ADMIN'));

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ code: 'ROLE_CHANGED' });
      expect(devTools.listUsers).not.toHaveBeenCalled();
    });

    it('rejects a token without sid before the session query', async () => {
      // Токен формата до v1.4: подпись, iss, aud и срок верны, но `sid` нет.
      const { auth: settings } = unitConfig();
      const legacy = sign({ role: 'PLAYER' }, settings.jwtSecret, {
        algorithm: 'HS256',
        issuer: settings.jwtIssuer,
        audience: settings.jwtAudience,
        subject: PLAYER_ID,
        expiresIn: 300,
        jwtid: 'legacy',
      });

      const response = await http()
        .get('/api/v1/leaderboard')
        .set('Authorization', `Bearer ${legacy}`);

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'INVALID_ACCESS_TOKEN' });
      expect(sessionQuery).not.toHaveBeenCalled();
    });

    it('does not query the session for public routes', async () => {
      await http().get('/health/live').expect(200);
      auth.register.mockRejectedValue(new Error('not reached in this test'));
      await http().post('/api/v1/auth/register').send({});

      expect(sessionQuery).not.toHaveBeenCalled();
    });
  });

  it('keeps health probes public and sends security headers', async () => {
    const response = await http().get('/health/live').expect(200, { status: 'ok' });

    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
    expect(response.headers['x-powered-by']).toBeUndefined();
  });

  it('relaxes CSP only for Swagger UI', async () => {
    const docs = await http().get('/api/docs').expect(200);

    expect(docs.headers['content-security-policy']).toContain("style-src 'self' 'unsafe-inline'");
    const api = await http().get('/api/v1/leaderboard');
    expect(api.headers['content-security-policy']).not.toContain('unsafe-inline');
  });

  it('validates DTOs: unknown fields and bad values give 400 with details', async () => {
    const response = await http()
      .post('/api/v1/auth/register')
      .send({ email: 'not-an-email', password: 'short', role: 'ADMIN' });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
    expect((response.body as { details: unknown[] }).details).toEqual(
      expect.arrayContaining([
        { field: 'role', reason: 'UNKNOWN_FIELD' },
        { field: 'email', reason: 'IS_EMAIL' },
        { field: 'password', reason: 'MIN_LENGTH' },
      ]),
    );
    expect(auth.register).not.toHaveBeenCalled();
  });

  it('puts the refresh token only into an HttpOnly cookie', async () => {
    auth.register.mockResolvedValue({
      user: { id: PLAYER_ID, email: 'p@example.com', role: 'PLAYER' },
      accessToken: 'access',
      expiresIn: 900,
      refreshToken: REFRESH,
    });

    const response = await http()
      .post('/api/v1/auth/register')
      .send({ email: 'P@Example.com', password: 'correct horse battery' })
      .expect(201);

    expect(response.body).toEqual({
      user: { id: PLAYER_ID, email: 'p@example.com', role: 'PLAYER' },
      accessToken: 'access',
      expiresIn: 900,
    });
    expect(auth.register).toHaveBeenCalledWith(
      { email: 'p@example.com', password: 'correct horse battery' },
      expect.objectContaining({ ipAddress: expect.any(String) as string }),
    );
    const cookie = String(response.headers['set-cookie']);
    expect(cookie).toContain(`refresh_token=${REFRESH}`);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth/);
  });

  it('requires the CSRF header on refresh and reads the token from the cookie', async () => {
    auth.refresh.mockResolvedValue({
      user: { id: PLAYER_ID, email: 'p@example.com', role: 'PLAYER' },
      accessToken: 'access',
      expiresIn: 900,
      refreshToken: 'b'.repeat(43),
    });

    const rejected = await http()
      .post('/api/v1/auth/refresh')
      .set('Cookie', `refresh_token=${REFRESH}`);
    expect(rejected.status).toBe(403);
    expect(rejected.body).toMatchObject({ code: 'CSRF_REJECTED' });
    expect(auth.refresh).not.toHaveBeenCalled();

    await http()
      .post('/api/v1/auth/refresh')
      .set('X-CSRF-Protection', '1')
      .set('Cookie', `refresh_token=${REFRESH}`)
      .expect(200);
    expect(auth.refresh).toHaveBeenCalledWith(REFRESH);
  });

  describe('login CSRF: register and login from a foreign site (§23.8, §31.3)', () => {
    const SIGNED_IN = {
      user: { id: PLAYER_ID, email: 'p@example.com', role: 'PLAYER' },
      accessToken: 'access',
      expiresIn: 900,
      refreshToken: REFRESH,
    };
    const FOREIGN = 'https://attacker.example';
    // Первый origin из CORS_ORIGINS по умолчанию.
    const TRUSTED = 'http://localhost:5173';

    it.each([
      [
        'an HTML form (urlencoded)',
        'application/x-www-form-urlencoded',
        'email=a%40example.com&password=whatever-password',
      ],
      [
        'a text/plain form with a JSON-looking body',
        'text/plain',
        '{"email":"a@example.com","password":"whatever-password"}',
      ],
      [
        'a multipart form',
        'multipart/form-data; boundary=x',
        '--x\r\nContent-Disposition: form-data; name="email"\r\n\r\na@example.com\r\n--x--\r\n',
      ],
    ])('answers 415 to %s before the body is read', async (_case, type, body) => {
      auth.login.mockResolvedValue(SIGNED_IN);

      const response = await http()
        .post('/api/v1/auth/login')
        .set('Origin', FOREIGN)
        .set('Content-Type', type)
        .set('X-Request-Id', 'req-form')
        .send(body);

      expect(response.status).toBe(415);
      expect(response.body).toEqual({
        statusCode: 415,
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: 'Request body must be JSON (Content-Type: application/json)',
        details: [],
        requestId: 'req-form',
      });
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(auth.login).not.toHaveBeenCalled();
    });

    it('answers 415 to a form even without Origin: no route takes a non-JSON body', async () => {
      const response = await http()
        .post('/api/v1/auth/register')
        .type('form')
        .send({ email: 'a@example.com', password: 'whatever-password' });

      expect(response.status).toBe(415);
      expect(auth.register).not.toHaveBeenCalled();
    });

    it.each(['login', 'register'])(
      'rejects JSON %s from a foreign Origin with 403',
      async (route) => {
        auth.login.mockResolvedValue(SIGNED_IN);
        auth.register.mockResolvedValue(SIGNED_IN);

        const response = await http()
          .post(`/api/v1/auth/${route}`)
          .set('Origin', FOREIGN)
          .send({ email: 'a@example.com', password: 'whatever-password' });

        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({ code: 'CSRF_REJECTED' });
        expect(response.headers['set-cookie']).toBeUndefined();
        expect(auth.login).not.toHaveBeenCalled();
        expect(auth.register).not.toHaveBeenCalled();
      },
    );

    it('signs in with JSON from an allowed Origin and from a non-browser client', async () => {
      auth.login.mockResolvedValue(SIGNED_IN);

      const browser = await http()
        .post('/api/v1/auth/login')
        .set('Origin', TRUSTED)
        .send({ email: 'a@example.com', password: 'whatever-password' })
        .expect(200);
      expect(String(browser.headers['set-cookie'])).toContain(`refresh_token=${REFRESH}`);

      // Без Origin (curl, сервер) — не браузерный запрос, login CSRF к нему неприменим.
      await http()
        .post('/api/v1/auth/login')
        .send({ email: 'a@example.com', password: 'whatever-password' })
        .expect(200);
      expect(auth.login).toHaveBeenCalledTimes(2);
    });

    it('lets a bodyless POST through (logout from a browser sends Content-Length: 0)', async () => {
      auth.logout.mockResolvedValue(undefined);

      const response = await http()
        .post('/api/v1/auth/logout')
        .set('Origin', TRUSTED)
        .set('X-CSRF-Protection', '1')
        .set('Content-Length', '0')
        .set('Cookie', `refresh_token=${REFRESH}`);

      expect(response.status).toBe(204);
      expect(auth.logout).toHaveBeenCalledWith(REFRESH);
    });
  });

  it('allows ADMIN endpoints only to administrators', async () => {
    devTools.listUsers.mockResolvedValue([]);

    const player = await http()
      .get('/api/v1/dev-tools/users')
      .set('Authorization', bearer(PLAYER_ID));
    expect(player.status).toBe(403);
    expect(player.body).toMatchObject({ code: 'FORBIDDEN' });

    await http()
      .get('/api/v1/dev-tools/users?limit=5&role=PLAYER')
      .set('Authorization', bearer(ADMIN_ID, 'ADMIN'))
      .expect(200, []);
    expect(devTools.listUsers).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 5, role: 'PLAYER' }),
    );

    const badLimit = await http()
      .get('/api/v1/dev-tools/users?limit=1e2')
      .set('Authorization', bearer(ADMIN_ID, 'ADMIN'));
    expect(badLimit.status).toBe(400);
  });

  it('requires a reason to block a user', async () => {
    const response = await http()
      .post(`/api/v1/admin/users/${PLAYER_ID}/block`)
      .set('Authorization', bearer(ADMIN_ID, 'ADMIN'))
      .send({});

    expect(response.status).toBe(400);
    expect(users.block).not.toHaveBeenCalled();
  });

  it('answers 413 PAYLOAD_TOO_LARGE above the body limit', async () => {
    const response = await http()
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ email: 'a@example.com', password: 'x'.repeat(150_000) }));

    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    // Идентификатор назначается до парсера тела (§26.5).
    expect(response.body).toMatchObject({ requestId: response.headers['x-request-id'] });
    expect(response.headers['x-request-id']).toEqual(expect.any(String));
  });

  describe('with other settings', () => {
    it('hides dev-tools with 404 when they are disabled', async () => {
      const disabled = await start({ DEV_TOOLS_ENABLED: 'false' });
      try {
        const response = await request(serverOf(disabled)).get('/api/v1/dev-tools/users');
        expect(response.status).toBe(404);
        expect(response.body).toMatchObject({ code: 'NOT_FOUND' });
      } finally {
        await disabled.close();
      }
    });

    it('serves the leaderboard by X-Player-Id alone only in the explicit test mode (§10.1)', async () => {
      leaderboard.getLeaderboard.mockResolvedValue({ top: [], currentPlayer: null });
      const testMode = await start({ LEADERBOARD_PLAYER_HEADER_TEST_MODE: 'true' });
      try {
        const call = (path: string) =>
          request(serverOf(testMode)).get(path).set('X-Player-Id', PLAYER_ID.toUpperCase());

        await call('/api/v1/leaderboard').expect(200, { top: [], currentPlayer: null });
        expect(leaderboard.getLeaderboard).toHaveBeenCalledWith(PLAYER_ID);
        expect(sessionQuery).not.toHaveBeenCalled();
        // Только рейтинг: другие маршруты по-прежнему требуют токен.
        expect((await call('/api/v1/auth/me')).status).toBe(401);
        // Без заголовка — 401, не рейтинг «ни от чьего имени».
        expect((await request(serverOf(testMode)).get('/api/v1/leaderboard')).status).toBe(401);
        // С токеном — обычная проверка: чужой X-Player-Id даёт 403.
        const spoofed = await call('/api/v1/leaderboard').set('Authorization', bearer(OTHER_ID));
        expect(spoofed.status).toBe(403);
        expect(spoofed.body).toMatchObject({ code: 'PLAYER_ID_MISMATCH' });
      } finally {
        await testMode.close();
      }
      // Без режима тот же вызов — 401.
      const response = await http().get('/api/v1/leaderboard').set('X-Player-Id', PLAYER_ID);
      expect(response.status).toBe(401);
      expect(leaderboard.getLeaderboard).toHaveBeenCalledTimes(1);
    });

    it('limits login attempts per IP with 429 RATE_LIMITED and Retry-After', async () => {
      auth.login.mockRejectedValue(new Error('not reached in this test'));
      const limited = await start({ AUTH_RATE_LIMIT_MAX_ATTEMPTS: '2' });
      try {
        const attempt = () =>
          request(serverOf(limited))
            .post('/api/v1/auth/login')
            .send({ email: 'a@example.com', password: 'whatever-password' });
        await attempt();
        await attempt();
        const response = await attempt();

        expect(response.status).toBe(429);
        expect(response.body).toMatchObject({ code: 'RATE_LIMITED' });
        expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
        expect(auth.login).toHaveBeenCalledTimes(2);
        // Счётчики ведёт хранилище провайдера PostgresThrottlerStorage (в production — общее в
        // PostgreSQL), а не встроенная память ThrottlerModule.
        const storage = limited.get<ThrottlerStorageService>(PostgresThrottlerStorage);
        expect(storage.storage.size).toBe(1);
      } finally {
        await limited.close();
      }
    });

    describe('TRUST_PROXY', () => {
      async function loginFrom(nest: INestApplication, forwardedFor?: string) {
        const call = request(serverOf(nest))
          .post('/api/v1/auth/login')
          .send({ email: 'a@example.com', password: 'whatever-password' });
        return forwardedFor === undefined ? call : call.set('X-Forwarded-For', forwardedFor);
      }
      const clientIps = () =>
        auth.login.mock.calls.map(
          ([, client]) => (client as { ipAddress: string | null }).ipAddress,
        );

      it('ignores X-Forwarded-For by default: a client cannot pick its own IP', async () => {
        auth.login.mockRejectedValue(new Error('not reached in this test'));
        const limited = await start({ AUTH_RATE_LIMIT_MAX_ATTEMPTS: '2' });
        try {
          await loginFrom(limited, '203.0.113.1');
          await loginFrom(limited, '203.0.113.2');
          const response = await loginFrom(limited, '203.0.113.3');

          // Все запросы — с одного адреса соединения: лимит общий, подмена заголовка не помогает.
          expect(response.status).toBe(429);
          expect(clientIps()).toHaveLength(2);
          for (const ip of clientIps()) {
            expect(ip).not.toMatch(/^203\.0\.113\./);
          }
        } finally {
          await limited.close();
        }
      });

      it('takes the client IP from X-Forwarded-For of a trusted proxy', async () => {
        auth.login.mockRejectedValue(new Error('not reached in this test'));
        const limited = await start({ AUTH_RATE_LIMIT_MAX_ATTEMPTS: '2', TRUST_PROXY: 'loopback' });
        try {
          await loginFrom(limited, '203.0.113.10');
          await loginFrom(limited, '203.0.113.10');
          const third = await loginFrom(limited, '203.0.113.10');
          const otherClient = await loginFrom(limited, '203.0.113.11');

          expect(third.status).toBe(429);
          // У другого клиента за тем же прокси — свой счётчик.
          expect(otherClient.status).not.toBe(429);
          expect(clientIps()).toEqual(['203.0.113.10', '203.0.113.10', '203.0.113.11']);
        } finally {
          await limited.close();
        }
      });

      it('counts only trusted hops: addresses a client prepends do not change its IP', async () => {
        auth.login.mockRejectedValue(new Error('not reached in this test'));
        const limited = await start({ AUTH_RATE_LIMIT_MAX_ATTEMPTS: '2', TRUST_PROXY: '1' });
        try {
          // Прокси дописывает адрес клиента справа; всё левее клиент мог подставить сам.
          await loginFrom(limited, '198.51.100.1, 203.0.113.20');
          await loginFrom(limited, '198.51.100.2, 203.0.113.20');
          const response = await loginFrom(limited, '198.51.100.3, 203.0.113.20');

          expect(response.status).toBe(429);
          expect(clientIps()).toEqual(['203.0.113.20', '203.0.113.20']);
        } finally {
          await limited.close();
        }
      });
    });
  });
});
