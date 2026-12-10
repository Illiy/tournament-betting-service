import type { HealthProfile } from '../../../apps/api/src/health/health.constants';
import { HealthService } from '../../../apps/api/src/health/health.service';
import type { PrismaService } from '../../../apps/api/src/infrastructure/database/prisma.service';
import {
  type ConsumerPauseReason,
  MetricsService,
} from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import type {
  ConsumerState,
  RabbitMQService,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import { metricValue } from '../../support/metrics';

/**
 * Readiness (§22.5): какие состояния RabbitMQ и PostgreSQL делают процесс неготовым (DEC-037).
 * Worker потребляет сообщения — ему нужна активная подписка; API сообщения не потребляет —
 * RabbitMQ у него в отчёте справочно и готовность не снимает (DEC-073).
 */
describe('HealthService (worker)', () => {
  let queryRaw: jest.Mock;
  let rabbitmq: {
    isConnected: jest.Mock<boolean, []>;
    consumerState: jest.Mock<ConsumerState, []>;
    pausedFor: jest.Mock<ConsumerPauseReason[], []>;
  };
  let metrics: MetricsService;
  let health: HealthService;

  beforeEach(() => {
    queryRaw = jest.fn().mockResolvedValue([{ result: 1 }]);
    rabbitmq = {
      isConnected: jest.fn(() => true),
      consumerState: jest.fn((): ConsumerState => 'active'),
      pausedFor: jest.fn((): ConsumerPauseReason[] => []),
    };
    metrics = new MetricsService();
    // Проверка базы идёт через пул API (DEC-036): пул событий может быть занят целиком.
    const prisma = { api: { $queryRaw: queryRaw } } as unknown as PrismaService;
    health = new HealthService(prisma, rabbitmq as unknown as RabbitMQService, metrics, 'worker');
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('is ready when PostgreSQL answers and every consumer is subscribed', async () => {
    await expect(health.readiness()).resolves.toEqual({
      status: 'ok',
      checks: { database: 'up', rabbitmq: 'up', shutdown: 'running' },
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('does not blame RabbitMQ for consumers paused while PostgreSQL is down', async () => {
    queryRaw.mockRejectedValue(new Error('connect ECONNREFUSED'));
    rabbitmq.consumerState.mockReturnValue('paused');
    rabbitmq.pausedFor.mockReturnValue(['database']);

    await expect(health.readiness()).resolves.toEqual({
      status: 'error',
      checks: { database: 'down', rabbitmq: 'up', shutdown: 'running' },
    });
  });

  it('reports RabbitMQ down while consumers are paused because publishing fails', async () => {
    rabbitmq.consumerState.mockReturnValue('paused');
    rabbitmq.pausedFor.mockReturnValue(['database', 'publisher']);

    await expect(health.readiness()).resolves.toMatchObject({
      status: 'error',
      checks: { database: 'up', rabbitmq: 'down' },
    });
  });

  it.each<[string, boolean, ConsumerState]>([
    ['the connection is lost', false, 'active'],
    ['a subscription is lost', true, 'inactive'],
  ])('reports RabbitMQ down when %s', async (_case, connected, state) => {
    rabbitmq.isConnected.mockReturnValue(connected);
    rabbitmq.consumerState.mockReturnValue(state);

    await expect(health.readiness()).resolves.toMatchObject({
      status: 'error',
      checks: { rabbitmq: 'down' },
    });
  });

  it('reports PostgreSQL down when the check does not answer within 2 seconds', async () => {
    jest.useFakeTimers();
    queryRaw.mockReturnValue(new Promise(() => undefined));

    const report = health.readiness();
    await jest.advanceTimersByTimeAsync(2_000);

    await expect(report).resolves.toMatchObject({ checks: { database: 'down' } });
  });

  it('stops being ready as soon as the shutdown starts', async () => {
    health.onModuleDestroy();

    await expect(health.readiness()).resolves.toEqual({
      status: 'error',
      checks: { database: 'up', rabbitmq: 'up', shutdown: 'in_progress' },
    });
  });

  it('exports readiness and dependency availability on every scrape', async () => {
    health.onModuleInit();
    queryRaw.mockRejectedValue(new Error('connect ECONNREFUSED'));
    rabbitmq.consumerState.mockReturnValue('paused');
    rabbitmq.pausedFor.mockReturnValue(['database']);

    const exposition = await metrics.render();

    expect(metricValue(exposition, 'app_ready')).toBe(0);
    expect(metricValue(exposition, 'app_dependency_up', { dependency: 'postgres' })).toBe(0);
    expect(metricValue(exposition, 'app_dependency_up', { dependency: 'rabbitmq' })).toBe(1);
    expect(metricValue(exposition, 'app_shutdown_in_progress')).toBe(0);
  });
});

describe('HealthService (api)', () => {
  let queryRaw: jest.Mock;
  let rabbitmq: {
    isConnected: jest.Mock<boolean, []>;
    topologyReady: jest.Mock<Promise<boolean>, []>;
    consumerState: jest.Mock<ConsumerState, []>;
    pausedFor: jest.Mock<ConsumerPauseReason[], []>;
  };
  let metrics: MetricsService;

  const create = (profile?: HealthProfile): HealthService => {
    const prisma = { api: { $queryRaw: queryRaw } } as unknown as PrismaService;
    return profile === undefined
      ? new HealthService(prisma, rabbitmq as unknown as RabbitMQService, metrics)
      : new HealthService(prisma, rabbitmq as unknown as RabbitMQService, metrics, profile);
  };

  beforeEach(() => {
    queryRaw = jest.fn().mockResolvedValue([{ result: 1 }]);
    // У API consumers нет: подписок не бывает, consumerState() всегда 'inactive'.
    rabbitmq = {
      isConnected: jest.fn(() => true),
      topologyReady: jest.fn(() => Promise.resolve(true)),
      consumerState: jest.fn((): ConsumerState => 'inactive'),
      pausedFor: jest.fn((): ConsumerPauseReason[] => []),
    };
    metrics = new MetricsService();
  });

  it('is ready with PostgreSQL and the RabbitMQ connection, without any consumer', async () => {
    await expect(create('api').readiness()).resolves.toEqual({
      status: 'ok',
      checks: { database: 'up', rabbitmq: 'up', shutdown: 'running' },
    });
    expect(rabbitmq.consumerState).not.toHaveBeenCalled();
  });

  it('uses the API checks by default', async () => {
    await expect(create().readiness()).resolves.toMatchObject({ status: 'ok' });
  });

  // Рейтинг и аутентификация работают без брокера: API его не потребляет (§22.5).
  it('stays ready without RabbitMQ and reports the broker as down', async () => {
    rabbitmq.isConnected.mockReturnValue(false);
    const health = create('api');
    health.onModuleInit();

    await expect(health.readiness()).resolves.toEqual({
      status: 'ok',
      checks: { database: 'up', rabbitmq: 'down', shutdown: 'running' },
    });
    const exposition = await metrics.render();
    expect(metricValue(exposition, 'app_ready')).toBe(1);
    expect(metricValue(exposition, 'app_dependency_up', { dependency: 'rabbitmq' })).toBe(0);
  });

  // Топологию объявляет только Worker (у пользователя API нет права configure, §31.4).
  it('stays ready before the Worker declares the topology and reports it', async () => {
    rabbitmq.topologyReady.mockResolvedValue(false);

    await expect(create('api').readiness()).resolves.toEqual({
      status: 'ok',
      checks: { database: 'up', rabbitmq: 'down', shutdown: 'running' },
    });
  });

  it('does not check the topology without a connection', async () => {
    rabbitmq.isConnected.mockReturnValue(false);

    await create('api').readiness();

    expect(rabbitmq.topologyReady).not.toHaveBeenCalled();
  });

  it('reports PostgreSQL down when SELECT 1 fails', async () => {
    queryRaw.mockRejectedValue(new Error('connect ECONNREFUSED'));

    await expect(create('api').readiness()).resolves.toEqual({
      status: 'error',
      checks: { database: 'down', rabbitmq: 'up', shutdown: 'running' },
    });
  });

  it('is not ready without PostgreSQL even when RabbitMQ is down too', async () => {
    queryRaw.mockRejectedValue(new Error('connect ECONNREFUSED'));
    rabbitmq.isConnected.mockReturnValue(false);

    await expect(create('api').readiness()).resolves.toMatchObject({
      status: 'error',
      checks: { database: 'down', rabbitmq: 'down' },
    });
  });

  it('stops being ready as soon as the shutdown starts', async () => {
    const health = create('api');
    health.onModuleDestroy();

    await expect(health.readiness()).resolves.toMatchObject({
      status: 'error',
      checks: { shutdown: 'in_progress' },
    });
    expect(metricValue(await metrics.render(), 'app_shutdown_in_progress')).toBe(1);
  });

  it('exports readiness of the API process on every scrape', async () => {
    create('api').onModuleInit();

    const exposition = await metrics.render();

    expect(metricValue(exposition, 'app_ready')).toBe(1);
    expect(metricValue(exposition, 'app_dependency_up', { dependency: 'postgres' })).toBe(1);
    expect(metricValue(exposition, 'app_dependency_up', { dependency: 'rabbitmq' })).toBe(1);
  });
});
