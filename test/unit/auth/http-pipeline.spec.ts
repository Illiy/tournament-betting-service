import type { Server } from 'node:http';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../../../apps/api/src/app.module';
import { appConfig } from '../../../apps/api/src/config/configuration';
import { MetricsServer } from '../../../apps/api/src/infrastructure/metrics/metrics.server';
import { RabbitMQService } from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import { configureApp } from '../../../apps/api/src/main';
import { AccessTokenService } from '../../../apps/api/src/modules/auth/access-token.service';
import { AuthService } from '../../../apps/api/src/modules/auth/auth.service';
import { DevToolsService } from '../../../apps/api/src/modules/dev-tools/dev-tools.service';
import { LeaderboardService } from '../../../apps/api/src/modules/leaderboard/leaderboard.service';
import { UsersService } from '../../../apps/api/src/modules/users/users.service';
import { logCaptureModule } from '../../support/log-capture';
import { unitConfig } from '../../support/unit';

const PLAYER_ID = '550e8400-e29b-41d4-a716-446655440000';
const OTHER_ID = '550e8400-e29b-41d4-a716-446655440001';
const ADMIN_ID = '550e8400-e29b-41d4-a716-4466554400aa';
const REFRESH = 'a'.repeat(43);

/**
 * HTTP-конвейер API без PostgreSQL и RabbitMQ: настоящие configureApp, глобальные guards,
 * ValidationPipe, CSRF, rate limit и фильтр ошибок; сервисы — заглушки (§23.10, §26.5).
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
  });

  const serverOf = (nest: INestApplication): Server => nest.getHttpServer() as Server;
  const http = () => request(serverOf(app));
  const bearer = (id: string, role: 'PLAYER' | 'ADMIN' = 'PLAYER') =>
    `Bearer ${tokens.issue({ id, role }).token}`;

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
      } finally {
        await limited.close();
      }
    });
  });
});
