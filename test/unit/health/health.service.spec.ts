import { HealthService } from '../../../src/health/health.service';
import type { PrismaService } from '../../../src/infrastructure/database/prisma.service';
import {
  type ConsumerPauseReason,
  MetricsService,
} from '../../../src/infrastructure/metrics/metrics.service';
import type {
  ConsumerState,
  RabbitMQService,
} from '../../../src/infrastructure/rabbitmq/rabbitmq.service';
import { metricValue } from '../../support/metrics';

/** Readiness (§22.5): какие состояния RabbitMQ и PostgreSQL делают сервис неготовым (DEC-037). */
describe('HealthService', () => {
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
    health = new HealthService(prisma, rabbitmq as unknown as RabbitMQService, metrics);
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
