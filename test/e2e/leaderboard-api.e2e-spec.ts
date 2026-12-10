import { BrokerProbe } from '../support/broker';
import { countBets, resetDatabase } from '../support/database';
import { createE2eApp, type E2eApp } from '../support/e2e';
import { settledEvent, uuid } from '../support/events';
import { metricValue } from '../support/metrics';
import { eventually } from '../support/wait';

/** Часть документа OpenAPI, которую проверяет тест. */
interface OpenApiDocument {
  paths: Record<
    string,
    {
      get?: {
        parameters: Array<{ name: string; in: string; required?: boolean }>;
        responses: Record<string, unknown>;
      };
    }
  >;
  components: { schemas: Record<string, unknown> };
}

/** §10, §12.4: Leaderboard API поверх данных, пришедших через RabbitMQ. */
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

  /** Публикует по одному settlement на каждую сумму и ждёт, пока все будут применены. */
  async function seed(amounts: string[]): Promise<string[]> {
    const events = amounts.map((winAmount) => settledEvent({ winAmount }));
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

  const byUuid = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  describe('X-Player-Id', () => {
    it.each([
      [undefined, 'X-Player-Id header is required'],
      ['', 'X-Player-Id header is required'],
      ['player-1', 'X-Player-Id header must be a UUID'],
      ['550e8400-e29b-41d4-a716-44665544000z', 'X-Player-Id header must be a UUID'],
    ])('answers 400 for %p', async (header, message) => {
      let call = e2e.http.get('/api/v1/leaderboard').set('X-Request-Id', 'req-validation-1');
      if (header !== undefined) {
        call = call.set('X-Player-Id', header);
      }

      const response = await call;

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message,
        requestId: 'req-validation-1',
      });
      expect(response.headers['x-request-id']).toBe('req-validation-1');
    });
  });

  it('returns an empty top and currentPlayer: null for a player without points', async () => {
    const response = await e2e.http.get('/api/v1/leaderboard').set('X-Player-Id', uuid());

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.body).toEqual({ top: [], currentPlayer: null });
  });

  it('returns only the first 100 of more than 100 players', async () => {
    // 105 игроков с очками 1 … 105.
    const players = await seed(Array.from({ length: 105 }, (_, i) => `${i + 1}.00`));

    const body = await e2e.leaderboard(players[0] as string);

    expect(body.top).toHaveLength(100);
    expect(body.top[0]).toEqual({ rank: 1, playerId: players[104], score: '105.000000' });
    expect(body.top[99]).toEqual({ rank: 100, playerId: players[5], score: '6.000000' });
    expect(body.currentPlayer).toEqual({ playerId: players[0], rank: 105, score: '1.000000' });
  });

  it('orders equal scores by playerId and gives each player a unique rank', async () => {
    const tied = await seed(['50.00', '50.00', '50.00']);
    const [leader] = await seed(['75.00']);
    const inOrder = [...tied].sort(byUuid);

    const body = await e2e.leaderboard(inOrder[2] as string);

    expect(body.top).toEqual([
      { rank: 1, playerId: leader, score: '75.000000' },
      ...inOrder.map((playerId, i) => ({ rank: i + 2, playerId, score: '50.000000' })),
    ]);
    expect(body.currentPlayer).toEqual({ playerId: inOrder[2], rank: 4, score: '50.000000' });
  });

  it('counts requests, errors and latency of the API', async () => {
    const before = await e2e.metrics();
    const count = (output: string, name: string, status: string) =>
      metricValue(output, name, { status_code: status }) ?? 0;

    await e2e.http.get('/api/v1/leaderboard').set('X-Player-Id', uuid()).expect(200);
    await e2e.http.get('/api/v1/leaderboard').set('X-Player-Id', 'bad').expect(400);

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
    it('reports liveness and readiness', async () => {
      await e2e.http.get('/health/live').expect(200, { status: 'ok' });
      await e2e.http.get('/health/ready').expect(200, {
        status: 'ok',
        checks: { database: 'up', rabbitmq: 'up', shutdown: 'running' },
      });
    });

    it('does not reveal the framework in X-Powered-By', async () => {
      const response = await e2e.http.get('/health/live').expect(200);
      expect(response.headers['x-powered-by']).toBeUndefined();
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

    it('documents the API and the event contracts in Swagger', async () => {
      await e2e.http.get('/api/docs').expect(200).expect('Content-Type', /html/);
      const response = await e2e.http.get('/api/docs-json').expect(200);
      const body = response.body as OpenApiDocument;

      const operation = body.paths['/api/v1/leaderboard']?.get;
      if (!operation) {
        throw new Error('GET /api/v1/leaderboard is not documented');
      }
      expect(operation.parameters).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'X-Player-Id', in: 'header', required: true }),
        ]),
      );
      expect(Object.keys(operation.responses)).toEqual(
        expect.arrayContaining(['200', '400', '503']),
      );
      expect(Object.keys(body.components.schemas)).toEqual(
        expect.arrayContaining([
          'LeaderboardResponseDto',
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
