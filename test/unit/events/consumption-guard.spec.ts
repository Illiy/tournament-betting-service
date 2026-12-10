import type { PinoLogger } from 'nestjs-pino';

import type { PrismaService } from '../../../apps/api/src/infrastructure/database/prisma.service';
import type { ConsumerPauseReason } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import type { RabbitMQService } from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import {
  ConsumptionGuard,
  DATABASE_PROBE,
  probeDelayMs,
  PUBLISHER_PROBE,
} from '../../../apps/api/src/modules/events/consumption-guard.service';

/** RabbitMQService в части паузы: причины паузы, как в настоящем сервисе. */
class FakeRabbitMQ {
  readonly reasons = new Set<ConsumerPauseReason>();
  readonly resumed: ConsumerPauseReason[] = [];
  /** Что происходит во время возобновления подписок (для проверки гонок). */
  onResume?: () => Promise<void> | void;
  checkPublisher = jest.fn<Promise<void>, [number]>().mockResolvedValue(undefined);

  pauseConsuming(reason: ConsumerPauseReason): Promise<void> {
    this.reasons.add(reason);
    return Promise.resolve();
  }

  async resumeConsuming(reason: ConsumerPauseReason): Promise<void> {
    if (!this.reasons.delete(reason)) {
      return;
    }
    this.resumed.push(reason);
    await this.onResume?.();
  }

  pausedFor(): ConsumerPauseReason[] {
    return [...this.reasons];
  }
}

/**
 * DEC-037: пауза consumers, пока зависимость недоступна, и проверка с нарастающей
 * задержкой. Время управляется фейковыми таймерами.
 */
describe('ConsumptionGuard', () => {
  let rabbitmq: FakeRabbitMQ;
  let selectOne: jest.Mock;
  let logger: Record<'info' | 'warn' | 'debug' | 'error', jest.Mock>;
  let guard: ConsumptionGuard;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-10T10:00:00Z') });
    rabbitmq = new FakeRabbitMQ();
    selectOne = jest.fn().mockResolvedValue([{ '?column?': 1 }]);
    logger = { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() };
    guard = new ConsumptionGuard(
      rabbitmq as unknown as RabbitMQService,
      { $queryRaw: selectOne } as unknown as PrismaService,
      logger as unknown as PinoLogger,
    );
  });

  afterEach(() => {
    guard.onModuleDestroy();
    jest.useRealTimers();
  });

  /** Моменты вызовов проверки (Date.now() фейковых таймеров). */
  let times: number[] = [];

  function recordTimes(mock: jest.Mock, implementation: () => Promise<unknown>): void {
    times = [];
    mock.mockImplementation(() => {
      times.push(Date.now());
      return implementation();
    });
  }

  it('pauses consumers at once and resumes them when the database answers', async () => {
    selectOne
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    await guard.pauseUntilDatabaseAvailable();
    expect(rabbitmq.pausedFor()).toEqual(['database']);

    await jest.advanceTimersByTimeAsync(1_000 + 2_000);
    expect(selectOne).toHaveBeenCalledTimes(2);
    expect(rabbitmq.pausedFor()).toEqual(['database']);

    await jest.advanceTimersByTimeAsync(4_000);
    expect(selectOne).toHaveBeenCalledTimes(3);
    expect(rabbitmq.resumed).toEqual(['database']);
    expect(rabbitmq.pausedFor()).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'database', pausedForMs: 7_000 }),
      'Database is available again',
    );
  });

  it('checks the database after 1, 2 and 4 seconds, then every 5 seconds', async () => {
    const start = Date.now();
    recordTimes(selectOne, () => Promise.reject(new Error('down')));

    await guard.pauseUntilDatabaseAvailable();
    await jest.advanceTimersByTimeAsync(30_000);

    expect(times.map((time) => time - start)).toEqual([
      1_000, 3_000, 7_000, 12_000, 17_000, 22_000, 27_000,
    ]);
    expect(rabbitmq.resumed).toEqual([]);
  });

  it('runs a single check loop however many messages ask for the pause', async () => {
    selectOne.mockRejectedValue(new Error('down'));

    await Promise.all(Array.from({ length: 10 }, () => guard.pauseUntilDatabaseAvailable()));
    await jest.advanceTimersByTimeAsync(1_000);

    expect(selectOne).toHaveBeenCalledTimes(1);
  });

  it('treats a check that does not answer in time as failed', async () => {
    selectOne.mockImplementationOnce(() => new Promise(() => undefined));

    await guard.pauseUntilDatabaseAvailable();
    // Первая проверка через 1 с зависает и через 3 с считается неудачной; следующая — ещё через 2 с.
    await jest.advanceTimersByTimeAsync(1_000 + DATABASE_PROBE.timeoutMs);
    expect(rabbitmq.resumed).toEqual([]);

    await jest.advanceTimersByTimeAsync(2_000);
    expect(rabbitmq.resumed).toEqual(['database']);
  });

  // Гонка: пока consumers подписывались, сообщение снова упало с той же причиной.
  it('keeps checking when the pause is requested again while consumers resume', async () => {
    let resumes = 0;
    rabbitmq.onResume = async () => {
      resumes += 1;
      if (resumes === 1) {
        await guard.pauseUntilDatabaseAvailable();
      }
    };

    await guard.pauseUntilDatabaseAvailable();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(rabbitmq.resumed).toEqual(['database']);
    // Пауза снова действует, и её никто не забыл снять: проверка продолжается.
    expect(rabbitmq.pausedFor()).toEqual(['database']);

    await jest.advanceTimersByTimeAsync(2_000);
    expect(rabbitmq.resumed).toEqual(['database', 'database']);
    expect(rabbitmq.pausedFor()).toEqual([]);
  });

  it('starts a pause that follows the previous one closely with a longer delay', async () => {
    await guard.pauseUntilDatabaseAvailable();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(rabbitmq.resumed).toEqual(['database']);

    // Через 10 с — снова: первая проверка уже не через 1 с, а через 2 с.
    await jest.advanceTimersByTimeAsync(10_000);
    await guard.pauseUntilDatabaseAvailable();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(rabbitmq.resumed).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(rabbitmq.resumed).toHaveLength(2);

    // Через минуту после снятия паузы задержка снова начинается с 1 с.
    await jest.advanceTimersByTimeAsync(60_000);
    await guard.pauseUntilDatabaseAvailable();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(rabbitmq.resumed).toHaveLength(3);
  });

  it('checks publishing with backoff up to 30 seconds and resumes when the broker accepts it', async () => {
    const start = Date.now();
    times = [];
    rabbitmq.checkPublisher.mockImplementation(() => {
      times.push(Date.now());
      return times.length < 7 ? Promise.reject(new Error('channel closed')) : Promise.resolve();
    });

    await guard.pauseUntilPublisherRecovers();
    expect(rabbitmq.pausedFor()).toEqual(['publisher']);
    await jest.advanceTimersByTimeAsync(200_000);

    expect(times.map((t) => t - start)).toEqual([
      1_000, 3_000, 7_000, 15_000, 31_000, 61_000, 91_000,
    ]);
    expect(rabbitmq.checkPublisher).toHaveBeenCalledWith(PUBLISHER_PROBE.timeoutMs);
    expect(rabbitmq.resumed).toEqual(['publisher']);
    expect(selectOne).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'publisher' }),
      'RabbitMQ publishing is available again',
    );
  });

  it('pauses for both reasons independently', async () => {
    selectOne.mockRejectedValueOnce(new Error('down'));
    rabbitmq.checkPublisher.mockResolvedValue(undefined);

    await guard.pauseUntilDatabaseAvailable();
    await guard.pauseUntilPublisherRecovers();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(rabbitmq.pausedFor()).toEqual(['database']);

    await jest.advanceTimersByTimeAsync(2_000);
    expect(rabbitmq.pausedFor()).toEqual([]);
  });

  it('reminds in the log at most once a minute that consumers are still paused', async () => {
    selectOne.mockRejectedValue(new Error('connect ECONNREFUSED'));

    await guard.pauseUntilDatabaseAvailable();
    await jest.advanceTimersByTimeAsync(150_000);

    const reminders = logger.warn.mock.calls.filter(
      ([, message]) => message === 'Consumers are still paused',
    );
    expect(reminders).toHaveLength(2);
    expect(reminders[0]?.[0]).toMatchObject({
      reason: 'database',
      errorMessage: 'connect ECONNREFUSED',
    });
  });

  it('stops checking when the application shuts down', async () => {
    selectOne.mockRejectedValue(new Error('down'));
    await guard.pauseUntilDatabaseAvailable();
    await jest.advanceTimersByTimeAsync(1_000);

    guard.onModuleDestroy();
    selectOne.mockResolvedValue([]);
    await jest.advanceTimersByTimeAsync(60_000);

    expect(selectOne).toHaveBeenCalledTimes(1);
    expect(rabbitmq.resumed).toEqual([]);
    // После остановки новая пауза проверку не запускает.
    await guard.pauseUntilPublisherRecovers();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(rabbitmq.checkPublisher).not.toHaveBeenCalled();
  });

  it.each([
    [0, 1_000],
    [1, 2_000],
    [2, 4_000],
    [3, 5_000],
    [40, 5_000],
  ])('waits %i → %i ms before a database check', (attempt, expected) => {
    expect(probeDelayMs(DATABASE_PROBE, attempt)).toBe(expected);
  });
});
