import { BrokerProbe } from '../support/broker';
import { countBets, resetDatabase } from '../support/database';
import { createE2eApp, type E2eApp } from '../support/e2e';
import { settledEvent, uuid } from '../support/events';
import { accessTokenFor, registerViaHttp } from '../support/iam';
import { metricValue } from '../support/metrics';
import { createTestUser } from '../support/players';
import { eventually } from '../support/wait';

/** Часть документа OpenAPI, которую проверяет тест. */
interface OpenApiDocument {
  paths: Record<
    string,
    {
      get?: {
        parameters: Array<{ name: string; in: string; required?: boolean }>;
        responses: Record<string, unknown>;
        security?: Array<Record<string, unknown>>;
      };
    }
  >;
  components: { schemas: Record<string, unknown>; securitySchemes?: Record<string, unknown> };
}

/** §10, §12.4, §23.10, §30: Leaderboard API с JWT поверх данных, пришедших через RabbitMQ. */
describe('Leaderboard API', () => {
  let e2e: E2eApp;
  let broker: BrokerProbe;

  beforeAll(async () => {
    broker = await BrokerProbe.open();
    await broker.purgeAll();
    e2e = await createE2eApp();
  });

  afterAll(async () => {
    await e2e?.close();
    await broker?.close();
  });

  beforeEach(async () => {
    await broker.purgeAll();
    await resetDatabase(e2e.prisma);
  });

  /** Регистрирует игроков, публикует по settlement на каждую сумму и ждёт применения. */
  async function seed(amounts: string[]): Promise<string[]> {
    const events = amounts.map((winAmount) => settledEvent({ playerId: uuid(), winAmount }));
    for (const event of events) {
      await createTestUser(e2e.prisma, { id: event.playerId });
    }
    await Promise.all(events.map((event) => e2e.producer.publish(event)));
    const betIds = events.map((event) => event.betId);
    await eventually(
      async () => {
        const settled = await countBets(e2e.prisma, betIds);
        if (settled < betIds.length) {
          throw new Error(`${settled} of ${betIds.length} bets settled`);
        }
      },
      { timeoutMs: 30_000 },
    );
    return events.map((event) => event.playerId);
  }

  const tokenOf = (playerId: string): Promise<string> => accessTokenFor(e2e.api, playerId);
  const byUuid = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  describe('authentication', () => {
    it('answers 401 AUTHENTICATION_REQUIRED without a token', async () => {
      const response = await e2e.http
        .get('/api/v1/leaderboard')
        .set('X-Request-Id', 'req-auth-1')
        .set('X-Player-Id', uuid());

      expect(response.status).toBe(401);
      expect(response.body).toEqual({
        statusCode: 401,
        code: 'AUTHENTICATION_REQUIRED',
        message: 'Authentication required',
        details: [],
        requestId: 'req-auth-1',
      });
    });

    it('answers 401 INVALID_ACCESS_TOKEN for a forged token', async () => {
      const response = await e2e.http
        .get('/api/v1/leaderboard')
        .set('Authorization', 'Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.');

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'INVALID_ACCESS_TOKEN' });
    });

    it('rejects a spoofed X-Player-Id with 403 PLAYER_ID_MISMATCH', async () => {
      const [me, victim] = await seed(['1.00', '2.00']);

      const response = await e2e.http
        .get('/api/v1/leaderboard')
        .set('Authorization', `Bearer ${await tokenOf(me as string)}`)
        .set('X-Player-Id', victim as string);

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({
        statusCode: 403,
        code: 'PLAYER_ID_MISMATCH',
        details: [],
      });
    });

    it('accepts an X-Player-Id equal to the token subject (original contract)', async () => {
      const [me] = await seed(['1.00']);

      const body = await e2e.leaderboard(await tokenOf(me as string), (me as string).toUpperCase());

      expect(body.currentPlayer).toEqual({ playerId: me, rank: 1, score: '1.000000' });
    });

    it('serves the original contract call (X-Player-Id only) in the explicit test mode', async () => {
      const [leader, me] = await seed(['5.00', '1.00']);
      const testMode = await createE2eApp({
        apiEnv: { LEADERBOARD_PLAYER_HEADER_TEST_MODE: 'true' },
        waitForConsumers: false,
      });
      try {
        // Вызов из исходного задания (§10.1): без access token, только X-Player-Id.
        const response = await testMode.http
          .get('/api/v1/leaderboard')
          .set('X-Player-Id', me as string);

        expect(response.status).toBe(200);
        expect(response.body).toEqual({
          top: [
            { rank: 1, playerId: leader, score: '5.000000' },
            { rank: 2, playerId: me, score: '1.000000' },
          ],
          currentPlayer: { playerId: me, rank: 2, score: '1.000000' },
        });
        const unknown = await testMode.http.get('/api/v1/leaderboard').set('X-Player-Id', uuid());
        expect(unknown.status).toBe(200);
        expect(unknown.body).toMatchObject({ currentPlayer: null });
      } finally {
        await testMode.close();
      }
    });

    it('answers 400 VALIDATION_ERROR for a malformed X-Player-Id', async () => {
      const [me] = await seed(['1.00']);

      const response = await e2e.http
        .get('/api/v1/leaderboard')
        .set('Authorization', `Bearer ${await tokenOf(me as string)}`)
        .set('X-Player-Id', 'player-1');

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: [{ field: 'X-Player-Id', reason: 'INVALID_UUID' }],
      });
    });
  });

  it('shows a newly registered player with score 0.000000 and a rank', async () => {
    const [leader] = await seed(['10.00']);
    const newcomer = await registerViaHttp(e2e.http);

    const body = await e2e.leaderboard(newcomer.accessToken);

    expect(body).toEqual({
      top: [
        { rank: 1, playerId: leader, score: '10.000000' },
        { rank: 2, playerId: newcomer.userId, score: '0.000000' },
      ],
      currentPlayer: { playerId: newcomer.userId, rank: 2, score: '0.000000' },
    });
  });

  it('gives an administrator currentPlayer: null and keeps them out of the top', async () => {
    const [player] = await seed(['3.00']);
    const admin = await createTestUser(e2e.prisma, { role: 'ADMIN' });

    const body = await e2e.leaderboard(await accessTokenFor(e2e.api, admin, 'ADMIN'));

    expect(body).toEqual({
      top: [{ rank: 1, playerId: player, score: '3.000000' }],
      currentPlayer: null,
    });
  });

  it('returns only the first 100 of more than 100 players', async () => {
    // 105 игроков с очками 1 … 105.
    const players = await seed(Array.from({ length: 105 }, (_, i) => `${i + 1}.00`));

    const body = await e2e.leaderboard(await tokenOf(players[0] as string));

    expect(body.top).toHaveLength(100);
    expect(body.top[0]).toEqual({ rank: 1, playerId: players[104], score: '105.000000' });
    expect(body.top[99]).toEqual({ rank: 100, playerId: players[5], score: '6.000000' });
    expect(body.currentPlayer).toEqual({ playerId: players[0], rank: 105, score: '1.000000' });
  });

  it('orders equal scores by playerId and gives each player a unique rank', async () => {
    const tied = await seed(['50.00', '50.00', '50.00']);
    const [leader] = await seed(['75.00']);
    const inOrder = [...tied].sort(byUuid);

    const body = await e2e.leaderboard(await tokenOf(inOrder[2] as string));

    expect(body.top).toEqual([
      { rank: 1, playerId: leader, score: '75.000000' },
      ...inOrder.map((playerId, i) => ({ rank: i + 2, playerId, score: '50.000000' })),
    ]);
    expect(body.currentPlayer).toEqual({ playerId: inOrder[2], rank: 4, score: '50.000000' });
  });

  it('counts requests, errors and latency of the API', async () => {
    const [me] = await seed(['1.00']);
    const before = await e2e.metrics();
    const count = (output: string, name: string, status: string) =>
      metricValue(output, name, { status_code: status }) ?? 0;

    await e2e.http
      .get('/api/v1/leaderboard')
      .set('Authorization', `Bearer ${await tokenOf(me as string)}`)
      .expect(200);
    await e2e.http
      .get('/api/v1/leaderboard')
      .set('Authorization', `Bearer ${await tokenOf(me as string)}`)
      .set('X-Player-Id', 'bad')
      .expect(400);

    const after = await e2e.metrics();
    expect(count(after, 'leaderboard_request_total', '200')).toBe(
      count(before, 'leaderboard_request_total', '200') + 1,
    );
    expect(count(after, 'leaderboard_request_total', '400')).toBe(
      count(before, 'leaderboard_request_total', '400') + 1,
    );
    expect(count(after, 'leaderboard_request_errors_total', '400')).toBe(
      count(before, 'leaderboard_request_errors_total', '400') + 1,
    );
    expect(count(after, 'leaderboard_request_duration_seconds_count', '200')).toBe(
      count(before, 'leaderboard_request_duration_seconds_count', '200') + 1,
    );
  });

  describe('service endpoints', () => {
    it('reports liveness and readiness without a token', async () => {
      await e2e.http.get('/health/live').expect(200, { status: 'ok' });
      await e2e.http.get('/health/ready').expect(200, {
        status: 'ok',
        checks: { database: 'up', rabbitmq: 'up', shutdown: 'running' },
      });
    });

    it('sends security headers and no X-Powered-By', async () => {
      const response = await e2e.http.get('/health/live').expect(200);

      expect(response.headers['x-powered-by']).toBeUndefined();
      expect(response.headers['content-security-policy']).toContain("default-src 'self'");
      expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    });

    it('allows CORS only for configured origins, with credentials', async () => {
      const allowed = await e2e.http
        .options('/api/v1/auth/refresh')
        .set('Origin', 'http://localhost:5173')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'x-csrf-protection');
      expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:5173');
      expect(allowed.headers['access-control-allow-credentials']).toBe('true');

      const foreign = await e2e.http
        .options('/api/v1/auth/refresh')
        .set('Origin', 'https://evil.example.com')
        .set('Access-Control-Request-Method', 'POST');
      expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('serves no Swagger when SWAGGER_ENABLED is false', async () => {
      const closed = await createE2eApp({
        env: { SWAGGER_ENABLED: 'false' },
        waitForConsumers: false,
      });
      try {
        await closed.http.get('/api/docs').expect(404);
        await closed.http.get('/api/docs-json').expect(404);
        await closed.http.get('/health/live').expect(200);
      } finally {
        await closed.close();
      }
    });

    it('documents the API, bearer auth and the event contracts in Swagger', async () => {
      const page = await e2e.http.get('/api/docs').expect(200).expect('Content-Type', /html/);
      // Swagger UI работает с ослабленным CSP только на своих страницах.
      expect(page.headers['content-security-policy']).toContain("style-src 'self' 'unsafe-inline'");
      const response = await e2e.http.get('/api/docs-json').expect(200);
      const body = response.body as OpenApiDocument;

      const operation = body.paths['/api/v1/leaderboard']?.get;
      if (!operation) {
        throw new Error('GET /api/v1/leaderboard is not documented');
      }
      expect(operation.parameters).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'X-Player-Id', in: 'header', required: false }),
        ]),
      );
      expect(operation.security).toEqual([{ bearer: [] }]);
      expect(Object.keys(operation.responses)).toEqual(
        expect.arrayContaining(['200', '400', '401', '403', '503']),
      );
      expect(body.components.securitySchemes).toHaveProperty('bearer');
      expect(Object.keys(body.paths)).toEqual(
        expect.arrayContaining([
          '/api/v1/auth/register',
          '/api/v1/auth/login',
          '/api/v1/auth/refresh',
          '/api/v1/auth/me',
        ]),
      );
      expect(Object.keys(body.components.schemas)).toEqual(
        expect.arrayContaining([
          'LeaderboardResponseDto',
          'ApiErrorResponseDto',
          'BetSettledEventDto',
          'BetRollbackEventDto',
        ]),
      );
    });

    it('does not expose /metrics on the API port', async () => {
      expect(e2e.metricsPort).not.toBe(e2e.apiPort);
      await e2e.http.get('/metrics').expect(404);
      await e2e.http.get('/api/metrics').expect(404);
      expect(await e2e.metrics()).toContain('# TYPE leaderboard_request_total counter');
    });
  });
});
