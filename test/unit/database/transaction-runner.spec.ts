import type { PinoLogger } from 'nestjs-pino';

import { ErrorCode } from '../../../apps/api/src/common/exceptions/error-codes';
import { BetNotFoundError } from '../../../apps/api/src/common/exceptions/event-processing.exceptions';
import { Prisma } from '../../../apps/api/src/infrastructure/database/generated/prisma/client';
import type { PrismaService } from '../../../apps/api/src/infrastructure/database/prisma.service';
import {
  type TransactionClient,
  TransactionRunner,
} from '../../../apps/api/src/infrastructure/database/transaction-runner.service';
import { MetricsService } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import { metricValue } from '../../support/metrics';
import { unitConfig } from '../../support/unit';

const deadlock = () =>
  new Prisma.PrismaClientKnownRequestError('Raw query failed', {
    code: 'P2010',
    clientVersion: '7.10.1',
    meta: {
      driverAdapterError: {
        name: 'DriverAdapterError',
        cause: { originalCode: '40P01', kind: 'TransactionWriteConflict' },
      },
    },
  });

/** §9.3, §21.6, §21.7: повтор всей транзакции и параметры транзакций. */
describe('TransactionRunner', () => {
  let metrics: MetricsService;
  let logger: { warn: jest.Mock };
  /** Транзакции пула events (обработка событий) и пула api (чтение рейтинга), DEC-036. */
  let transaction: jest.Mock;
  let apiTransaction: jest.Mock;
  const tx = { $executeRawUnsafe: jest.fn() } as unknown as TransactionClient;

  function runner(maxRetries = '3'): TransactionRunner {
    const prisma = {
      $transaction: transaction,
      api: { $transaction: apiTransaction },
    } as unknown as PrismaService;
    return new TransactionRunner(
      prisma,
      metrics,
      unitConfig({ DATABASE_TRANSACTION_MAX_RETRIES: maxRetries }),
      logger as unknown as PinoLogger,
    );
  }

  async function failures(operation: string, errorCode: string): Promise<number | undefined> {
    return metricValue(await metrics.render(), 'database_transaction_failures_total', {
      operation,
      error_code: errorCode,
    });
  }

  beforeEach(() => {
    metrics = new MetricsService();
    logger = { warn: jest.fn() };
    transaction = jest.fn(async (work: (client: TransactionClient) => Promise<unknown>) =>
      work(tx),
    );
    apiTransaction = jest.fn(async (work: (client: TransactionClient) => Promise<unknown>) =>
      work(tx),
    );
  });

  it('runs the work in one READ COMMITTED transaction with bounded waits', async () => {
    await expect(runner().run('bet.settled', () => Promise.resolve('done'))).resolves.toBe('done');

    expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 5_000,
      timeout: 15_000,
    });
    expect(apiTransaction).not.toHaveBeenCalled();
  });

  it('retries the whole transaction after a deadlock and succeeds', async () => {
    let attempts = 0;
    const work = jest.fn(() => {
      attempts += 1;
      return attempts < 3 ? Promise.reject(deadlock()) : Promise.resolve('committed');
    });

    await expect(runner().run('bet.settled', work)).resolves.toBe('committed');

    expect(work).toHaveBeenCalledTimes(3);
    expect(transaction).toHaveBeenCalledTimes(3);
    expect(
      logger.warn.mock.calls.map(
        ([fields]) => (fields as { transactionAttempt: number }).transactionAttempt,
      ),
    ).toEqual([1, 2]);
    expect(await failures('bet.settled', ErrorCode.DATABASE_TRANSACTION_FAILED)).toBe(2);
  });

  it('gives up after the configured number of retries and rethrows the last error', async () => {
    const thrown: Error[] = [];
    const work = jest.fn(() => {
      const error = deadlock();
      thrown.push(error);
      return Promise.reject(error);
    });

    const failure = await runner('2')
      .run('bet.rollback', work)
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(work).toHaveBeenCalledTimes(3);
    expect(failure).toBe(thrown[2]);
    expect(await failures('bet.rollback', ErrorCode.DATABASE_TRANSACTION_FAILED)).toBe(3);
  });

  it('does not retry when retries are disabled', async () => {
    const work = jest.fn(() => Promise.reject(deadlock()));

    await expect(runner('0').run('bet.settled', work)).rejects.toThrow('Raw query failed');
    expect(work).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new BetNotFoundError('8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01'), ErrorCode.BET_NOT_FOUND],
    [
      new Prisma.PrismaClientInitializationError('unreachable', '7.10.1'),
      ErrorCode.DATABASE_UNAVAILABLE,
    ],
    [
      Object.assign(new Error('duplicate key'), { code: '23505' }),
      ErrorCode.DATABASE_CONSTRAINT_VIOLATION,
    ],
    [new Error('boom'), ErrorCode.UNEXPECTED_ERROR],
  ])('does not retry %p and counts it as %s', async (error, errorCode) => {
    const work = jest.fn(() => Promise.reject(error));

    await expect(runner().run('bet.settled', work)).rejects.toBe(error);
    expect(work).toHaveBeenCalledTimes(1);
    expect(await failures('bet.settled', errorCode)).toBe(1);
  });

  it('times committed and rolled back transactions separately', async () => {
    await runner().run('bet.settled', () => Promise.resolve());
    await runner('0')
      .run('bet.settled', () => Promise.reject(new Error('boom')))
      .catch(() => undefined);

    const output = await metrics.render();
    for (const outcome of ['commit', 'rollback']) {
      expect(
        metricValue(output, 'database_transaction_duration_seconds_count', {
          operation: 'bet.settled',
          outcome,
        }),
      ).toBe(1);
    }
  });

  describe('readSnapshot', () => {
    it('reads in one read-only REPEATABLE READ transaction of the api pool', async () => {
      await expect(
        runner().readSnapshot('leaderboard', () => Promise.resolve('snapshot')),
      ).resolves.toBe('snapshot');

      expect(apiTransaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        maxWait: 5_000,
        timeout: 15_000,
      });
      // Пул обработки событий для чтения рейтинга не используется (DEC-036).
      expect(transaction).not.toHaveBeenCalled();
      expect(tx.$executeRawUnsafe).toHaveBeenCalledWith('SET TRANSACTION READ ONLY');
    });

    it('does not retry a failed read', async () => {
      apiTransaction.mockImplementation(
        async (work: (client: TransactionClient) => Promise<unknown>) => work(tx),
      );
      const work = jest.fn(() => Promise.reject(deadlock()));

      await expect(runner().readSnapshot('leaderboard', work)).rejects.toThrow('Raw query failed');
      expect(work).toHaveBeenCalledTimes(1);
      expect(await failures('leaderboard', ErrorCode.DATABASE_TRANSACTION_FAILED)).toBe(1);
    });
  });
});
