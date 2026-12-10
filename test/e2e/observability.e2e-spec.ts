import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

import { ErrorCode } from '../../apps/api/src/common/exceptions/error-codes';
import {
  BET_EVENTS_QUEUE,
  DEAD_LETTER_QUEUES,
} from '../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import {
  type LeaderboardSnapshot,
  LeaderboardRepository,
} from '../../apps/api/src/modules/leaderboard/leaderboard.repository';
import { BrokerProbe } from '../support/broker';
import { findBet, resetDatabase } from '../support/database';
import { createE2eApp, type E2eApp } from '../support/e2e';
import { registerPlayersOf, rollbackEvent, settledEvent } from '../support/events';
import { accessTokenFor } from '../support/iam';
import { metricValue } from '../support/metrics';
import { createTestUser } from '../support/players';
import { hostAndPort, TcpProxy, viaProxy } from '../support/tcp-proxy';
import { eventually, sleep } from '../support/wait';

/** Лидерборд, который отвечает медленно: проверка latency histogram (§22.11). */
class SlowLeaderboardRepository extends LeaderboardRepository {
  override async snapshot(playerId: string, limit?: number): Promise<LeaderboardSnapshot> {
    await sleep(300);
    return super.snapshot(playerId, limit);
  }
}

/**
 * §22.11: логи, метрики, readiness и мониторинг отказов на работающем приложении.
 * PostgreSQL и RabbitMQ подключены через TCP-прокси: тест «роняет» и возвращает их,
 * не трогая общие тестовые контейнеры. Readiness и метрики зависимостей — у API (HTTP);
 * метрики обработки событий, DLQ и consumer-а — у Worker-а (workerMetrics).
 */
describe('Observability', () => {
  let e2e: E2eApp;
  let broker: BrokerProbe;
  let postgres: TcpProxy;
  let rabbitmq: TcpProxy;

  beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL as string;
    const rabbitmqUrl = process.env.RABBITMQ_URL as string;
    postgres = new TcpProxy(...hostAndPort(databaseUrl, 5432));
    rabbitmq = new TcpProxy(...hostAndPort(rabbitmqUrl, 5672));
    await postgres.start();
    await rabbitmq.start();

    broker = await BrokerProbe.open();
    await broker.purgeAll();
    e2e = await createE2eApp({
      env: {
        DATABASE_URL: viaProxy(databaseUrl, postgres),
        RABBITMQ_URL: viaProxy(rabbitmqUrl, rabbitmq),
      },
    });
  });

  afterAll(async () => {
    await e2e?.close();
    await broker?.close();
    await postgres?.close();
    await rabbitmq?.close();
  });

  beforeEach(async () => {
    await broker.purgeAll();
    await resetDatabase(e2e.prisma);
  });

  /** Метрики Worker-а: обработка событий, DLQ, consumer, его соединения. */
  async function metric(name: string, labels: Record<string, string> = {}): Promise<number> {
    return metricValue(await e2e.workerMetrics(), name, labels) ?? 0;
  }

  /** Метрики API: HTTP, readiness, зависимости API. */
  async function apiMetric(name: string, labels: Record<string, string> = {}): Promise<number> {
    return metricValue(await e2e.metrics(), name, labels) ?? 0;
  }

  /** Access token нового зарегистрированного игрока: рейтинг отдаётся только с ним (§23.10). */
  async function playerToken(app: E2eApp = e2e): Promise<string> {
    const playerId = await createTestUser(app.prisma);
    return accessTokenFor(app.api, playerId);
  }

  async function waitForMetric(
    name: string,
    labels: Record<string, string>,
    accept: (value: number) => boolean,
    timeoutMs = 20_000,
  ): Promise<void> {
    await eventually(
      async () => {
        const value = await metric(name, labels);
        if (!accept(value)) {
          throw new Error(`${name}${JSON.stringify(labels)} is ${value}`);
        }
      },
      { timeoutMs },
    );
  }

  async function waitForReadiness(status: number, checks: Record<string, string>): Promise<void> {
    await eventually(
      async () => {
        const response = await e2e.http.get('/health/ready');
        expect(response.status).toBe(status);
        expect(response.body.checks).toMatchObject(checks);
      },
      { timeoutMs: 30_000, intervalMs: 200 },
    );
  }

  it('logs a successful event and increments the processed counter', async () => {
    const labels = { event_type: 'bet.settled' };
    const before = await metric('bet_events_processed_total', labels);

    const event = await e2e.producer.publishSettled({
      playerId: await createTestUser(e2e.prisma),
      currency: 'USD',
      stake: '1',
      winAmount: '12.00',
    });
    await e2e.waitForScore(event.playerId, '12.000000');

    expect(await metric('bet_events_processed_total', labels)).toBe(before + 1);
    expect(e2e.logs.withMessage('Bet settlement processed', { eventId: event.eventId })).toEqual([
      expect.objectContaining({
        level: 'info',
        service: 'tournament-betting-test',
        environment: 'test',
        eventType: 'bet.settled',
        betId: event.betId,
        playerId: event.playerId,
        timestamp: expect.any(String),
      }),
    ]);
    expect(await metric('bet_settlement_score_total')).toBeGreaterThanOrEqual(12);
  });

  it('counts a duplicate without awarding points again', async () => {
    const labels = { event_type: 'bet.settled' };
    const event = settledEvent({ winAmount: '7.00' });
    await registerPlayersOf(e2e.prisma, event);
    await e2e.producer.publish(event);
    await e2e.waitForScore(event.playerId, '7.000000');
    const duplicates = await metric('bet_events_duplicate_total', labels);
    const processed = await metric('bet_events_processed_total', labels);

    await e2e.producer.publish(event);

    await waitForMetric('bet_events_duplicate_total', labels, (value) => value === duplicates + 1);
    expect(await metric('bet_events_processed_total', labels)).toBe(processed);
    expect(await e2e.scoreOf(event.playerId)).toBe('7.000000');
    expect(
      e2e.logs.withMessage('Duplicate event ignored', { eventId: event.eventId }),
    ).toHaveLength(1);
  });

  it('counts a failed event and its dead-lettering, and the DLQ depth shows it', async () => {
    const labels = { event_type: 'bet.settled', error_code: ErrorCode.UNSUPPORTED_CURRENCY };
    const failed = await metric('bet_events_failed_total', labels);
    const deadLettered = await metric('bet_event_dlq_total', labels);
    const event = settledEvent({ currency: 'XYZ' });
    await registerPlayersOf(e2e.prisma, event);

    await e2e.producer.publish(event);

    await waitForMetric('bet_event_dlq_total', labels, (value) => value === deadLettered + 1);
    expect(await metric('bet_events_failed_total', labels)).toBe(failed + 1);
    // DLQMessagesDetected читает глубину DLQ типа события (§29.1): bet.settled.dlq.
    expect(await broker.depth(DEAD_LETTER_QUEUES.settled)).toBe(1);
    expect(await broker.depth(DEAD_LETTER_QUEUES.rollback)).toBe(0);
    expect(
      e2e.logs.withMessage('Failed to process bet event, event sent to DLQ', {
        eventId: event.eventId,
      }),
    ).toEqual([
      expect.objectContaining({
        level: 'error',
        errorCode: ErrorCode.UNSUPPORTED_CURRENCY,
        action: 'dead_letter',
        currency: 'XYZ',
      }),
    ]);
  });

  it('counts retries and keeps one correlation ID and trace ID through the whole chain', async () => {
    const labels = { event_type: 'bet.rollback', error_code: ErrorCode.BET_NOT_FOUND };
    const retries = await metric('bet_event_retry_total', labels);
    const correlationId = `chain-${randomUUID()}`;
    const settled = settledEvent({ winAmount: '15.00' });
    await registerPlayersOf(e2e.prisma, settled);

    // Rollback приходит раньше settlement: сначала retry, затем успешная обработка.
    await e2e.producer.publish(rollbackEvent(settled), { correlationId });
    await waitForMetric('bet_event_retry_total', labels, (value) => value >= retries + 1);
    await e2e.producer.publish(settled, { correlationId });
    await eventually(async () => {
      expect(await findBet(e2e.prisma, settled.betId)).toMatchObject({ status: 'ROLLED_BACK' });
    });

    const chain = e2e.logs.where({ correlationId });
    expect(chain.map((record) => record.message)).toEqual(
      expect.arrayContaining([
        'Bet event scheduled for retry',
        'Bet settlement committed',
        'Bet settlement processed',
        'Bet rollback committed',
        'Bet rollback processed',
      ]),
    );
    expect(new Set(chain.map((record) => record.betId))).toEqual(new Set([settled.betId]));
    // traceparent переносится в копию для retry: у rollback один trace-id на всех попытках.
    const rollbackTraces = new Set(
      chain.filter((record) => record.eventType === 'bet.rollback').map((record) => record.traceId),
    );
    expect(rollbackTraces.size).toBe(1);
    expect([...rollbackTraces][0]).toMatch(/^[\da-f]{32}$/);
    const retryAttempts = chain
      .filter((record) => record.eventType === 'bet.rollback')
      .map((record) => record.retryAttempt);
    expect(retryAttempts[0]).toBe(0);
    expect(Math.max(...(retryAttempts as number[]))).toBeGreaterThanOrEqual(1);
  });

  it('logs an HTTP request with its request ID as the correlation ID', async () => {
    const requestId = `req-${randomUUID()}`;

    const token = await playerToken();
    const response = await e2e.http
      .get('/api/v1/leaderboard')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Request-Id', requestId);

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).toBe(requestId);
    expect(e2e.logs.withMessage('HTTP request completed', { correlationId: requestId })).toEqual([
      expect.objectContaining({
        level: 'info',
        req: expect.objectContaining({ id: requestId, method: 'GET', url: '/api/v1/leaderboard' }),
        res: { statusCode: 200 },
        durationMs: expect.any(Number),
      }),
    ]);
  });

  it('records a slow leaderboard request in the latency histogram', async () => {
    const slow = await createE2eApp({
      apiOverrides: [{ provide: LeaderboardRepository, useClass: SlowLeaderboardRepository }],
      waitForConsumers: false,
    });
    try {
      const bucket = (output: string, le: string) =>
        metricValue(output, 'leaderboard_request_duration_seconds_bucket', {
          status_code: '200',
          le,
        }) ?? 0;
      const before = await slow.metrics();

      const token = await playerToken(slow);
      await slow.http
        .get('/api/v1/leaderboard')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      const after = await slow.metrics();
      expect(bucket(after, '0.25')).toBe(bucket(before, '0.25'));
      expect(bucket(after, '+Inf')).toBe(bucket(before, '+Inf') + 1);
      const sum = (output: string) =>
        metricValue(output, 'leaderboard_request_duration_seconds_sum', { status_code: '200' }) ??
        0;
      expect(sum(after) - sum(before)).toBeGreaterThanOrEqual(0.3);
    } finally {
      await slow.close();
    }
  });

  it('pauses the consumers during a PostgreSQL outage and loses no event and no attempt', async () => {
    await waitForReadiness(200, { database: 'up', rabbitmq: 'up' });
    const connectionErrors = await apiMetric('database_connection_errors_total');
    const retryLabels = { event_type: 'bet.settled', error_code: ErrorCode.DATABASE_UNAVAILABLE };
    const retries = await metric('bet_event_retry_total', retryLabels);
    // Игрок и его токен — до отказа базы.
    const event = settledEvent({ winAmount: '33.00' });
    await registerPlayersOf(e2e.prisma, event);
    const token = await accessTokenFor(e2e.api, event.playerId);

    await postgres.cut();
    try {
      await waitForReadiness(503, { database: 'down', rabbitmq: 'up' });
      expect(await apiMetric('app_ready')).toBe(0);
      expect(await apiMetric('app_dependency_up', { dependency: 'postgres' })).toBe(0);
      expect(await apiMetric('app_dependency_up', { dependency: 'rabbitmq' })).toBe(1);
      // Обрыв открытых соединений пула виден в отдельной метрике.
      expect(await apiMetric('database_connection_errors_total')).toBeGreaterThan(connectionErrors);

      // API отвечает 503 без деталей.
      const api = await e2e.http.get('/api/v1/leaderboard').set('Authorization', `Bearer ${token}`);
      expect(api.status).toBe(503);
      expect(api.body).toMatchObject({ message: 'Service temporarily unavailable' });

      // Событие получено, транзакция не началась: consumers встают на паузу (DEC-037),
      // событие возвращается в свою очередь без расхода попытки.
      await e2e.producer.publish(event);
      await waitForMetric('app_consumers_paused', { reason: 'database' }, (value) => value === 1);
      await eventually(async () => {
        expect(await broker.consumers(BET_EVENTS_QUEUE)).toBe(0);
        expect(await broker.depth(BET_EVENTS_QUEUE)).toBe(1);
      });
      expect(e2e.logs.withMessage('Consumers paused', { reason: 'database' })).toHaveLength(1);

      // Отказ длиннее всего бюджета повторов (300 + 600 + 900 мс): событие не уходит ни в retry,
      // ни в DLQ.
      await sleep(4_000);
      expect(await broker.depth(BET_EVENTS_QUEUE)).toBe(1);
      expect(await broker.retryDepth()).toBe(0);
      expect(await broker.deadLetterDepth()).toBe(0);
      expect(await metric('bet_event_retry_total', retryLabels)).toBe(retries);

      await postgres.restore();
      await waitForReadiness(200, { database: 'up', rabbitmq: 'up' });
      await e2e.waitForScore(event.playerId, '33.000000');
      expect(await metric('app_consumers_paused', { reason: 'database' })).toBe(0);
      expect(await apiMetric('app_ready')).toBe(1);
      await eventually(async () => {
        expect(await broker.consumers(BET_EVENTS_QUEUE)).toBe(1);
      });
      expect(await metric('bet_event_retry_total', retryLabels)).toBe(retries);
      expect(e2e.logs.withMessage('Database is available again')).toHaveLength(1);
    } finally {
      await postgres.restore().catch(() => undefined);
    }
  });

  it('answers 503, not 500, when the connection drops in the middle of a request', async () => {
    await waitForReadiness(200, { database: 'up', rabbitmq: 'up' });
    const unhandled = await apiMetric('app_unhandled_errors_total', { source: 'http' });
    const playerId = await createTestUser(e2e.prisma);
    const token = await accessTokenFor(e2e.api, playerId);
    const databaseUrl = process.env.DATABASE_URL as string;
    // Прямые соединения мимо прокси: одно держит блокировку, другое следит за ожиданием.
    const holder = new Client({ connectionString: databaseUrl });
    const observer = new Client({ connectionString: databaseUrl });
    await holder.connect();
    await observer.connect();
    const requestId = `req-${randomUUID()}`;
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE player_scores IN ACCESS EXCLUSIVE MODE');
      // Запрос рейтинга ждёт блокировку внутри своей транзакции: обрыв приходится на середину запроса.
      const request = e2e.http
        .get('/api/v1/leaderboard')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Request-Id', requestId)
        .then((response) => response);
      await eventually(
        async () => {
          const waiting = await observer.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          );
          expect(waiting.rows[0]?.count).toBeGreaterThan(0);
        },
        { timeoutMs: 10_000, intervalMs: 20 },
      );

      await postgres.cut();
      const response = await request;

      expect(response.status).toBe(503);
      // Формат ошибок API (§10.4): без деталей сбоя.
      expect(response.body).toMatchObject({
        statusCode: 503,
        message: 'Service temporarily unavailable',
        details: [],
        requestId,
      });
      expect(
        e2e.logs.withMessage('Database unavailable', {
          correlationId: requestId,
          errorCode: ErrorCode.DATABASE_UNAVAILABLE,
        }),
      ).toHaveLength(1);
      expect(e2e.logs.withMessage('Unhandled HTTP error', { correlationId: requestId })).toEqual(
        [],
      );
      expect(await apiMetric('app_unhandled_errors_total', { source: 'http' })).toBe(unhandled);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      await observer.end();
      await postgres.restore().catch(() => undefined);
    }
    await waitForReadiness(200, { database: 'up', rabbitmq: 'up' });
  });

  it('detects a RabbitMQ outage and resubscribes the consumers after it', async () => {
    await waitForReadiness(200, { database: 'up', rabbitmq: 'up' });
    const lost = await metric('rabbitmq_errors_total', { kind: 'connection_lost' });

    const playerId = await createTestUser(e2e.prisma);
    const token = await accessTokenFor(e2e.api, playerId);

    await rabbitmq.cut();
    try {
      // API сообщения не потребляет (§22.5): он остаётся готовым и показывает брокер справочно.
      await waitForReadiness(200, { database: 'up', rabbitmq: 'down' });
      expect(await apiMetric('app_ready')).toBe(1);
      expect(await apiMetric('app_dependency_up', { dependency: 'rabbitmq' })).toBe(0);
      const board = await e2e.http
        .get('/api/v1/leaderboard')
        .set('Authorization', `Bearer ${token}`);
      expect(board.status).toBe(200);
      // Worker без подписки не готов.
      await eventually(async () => {
        expect(await metric('app_ready')).toBe(0);
      });
      expect(await metric('rabbitmq_errors_total', { kind: 'connection_lost' })).toBeGreaterThan(
        lost,
      );
      // ConsumerUnavailable читает число consumers очереди на стороне брокера.
      await eventually(async () => {
        expect(await broker.consumers(BET_EVENTS_QUEUE)).toBe(0);
      });
      await waitForMetric(
        'rabbitmq_errors_total',
        { kind: 'connect_failed' },
        (value) => value >= 1,
      );

      await rabbitmq.restore();
      await waitForReadiness(200, { database: 'up', rabbitmq: 'up' });
      // Consumer Worker-а переподписывается своим ходом, и Worker снова готов.
      await e2e.waitUntilConsuming();
      await eventually(async () => {
        expect(await metric('app_ready')).toBe(1);
      });
      await eventually(async () => {
        expect(await broker.consumers(BET_EVENTS_QUEUE)).toBe(1);
      });
      expect(await apiMetric('app_dependency_up', { dependency: 'rabbitmq' })).toBe(1);

      const event = await e2e.producer.publishSettled({
        playerId,
        currency: 'USD',
        stake: '1',
        winAmount: '4.00',
      });
      await e2e.waitForScore(event.playerId, '4.000000');
    } finally {
      await rabbitmq.restore().catch(() => undefined);
    }
  });

  // Самодостаточный: сам вызывает ошибки соединений, в тексте которых драйверы могли бы вернуть
  // строку подключения, и проверяет записи лога, появившиеся после этого.
  it('does not write credentials to logs or metrics, also in connection errors', async () => {
    const secrets = [
      new URL(process.env.DATABASE_URL as string).password,
      new URL(process.env.RABBITMQ_URL as string).password,
    ].map((password) => `:${decodeURIComponent(password)}@`);
    await waitForReadiness(200, { database: 'up', rabbitmq: 'up' });
    const logStart = e2e.logs.raw.length;
    const lost = await metric('rabbitmq_errors_total', { kind: 'connection_lost' });
    const failed = await metric('rabbitmq_errors_total', { kind: 'connect_failed' });
    const databaseErrors = await apiMetric('database_connection_errors_total');
    const playerId = await createTestUser(e2e.prisma);
    const token = await accessTokenFor(e2e.api, playerId);

    await postgres.cut();
    await rabbitmq.cut();
    try {
      await waitForReadiness(503, { database: 'down', rabbitmq: 'down' });
      // Запрос рейтинга при недоступной базе: ошибка соединения попадает и в лог HTTP.
      const api = await e2e.http.get('/api/v1/leaderboard').set('Authorization', `Bearer ${token}`);
      expect(api.status).toBe(503);
      await waitForMetric('rabbitmq_errors_total', { kind: 'connect_failed' }, (value) => {
        return value > failed;
      });
      expect(await metric('rabbitmq_errors_total', { kind: 'connection_lost' })).toBeGreaterThan(
        lost,
      );
      expect(await apiMetric('database_connection_errors_total')).toBeGreaterThan(databaseErrors);
    } finally {
      await postgres.restore();
      await rabbitmq.restore();
    }
    await waitForReadiness(200, { database: 'up', rabbitmq: 'up' });

    const newLogs = e2e.logs.raw.slice(logStart);
    const errorLogs = newLogs.filter((line) => /"level":"(warn|error)"/.test(line));
    // Проверка не пустая: ошибки соединений с обеими зависимостями записаны.
    expect(errorLogs.some((line) => line.includes('RabbitMQ connection'))).toBe(true);
    expect(errorLogs.some((line) => line.includes('Database unavailable'))).toBe(true);
    const logs = e2e.logs.raw.join('\n');
    const metrics = `${await e2e.metrics()}\n${await e2e.workerMetrics()}`;
    for (const secret of secrets) {
      expect(logs).not.toContain(secret);
      expect(metrics).not.toContain(secret);
    }
    expect(logs).not.toMatch(/(postgres(ql)?|amqps?):\/\/[^\s"@/[]+:[^\s"@/]+@/);
  });
});
