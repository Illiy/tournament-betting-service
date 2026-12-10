import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { appConfig } from '../../config/configuration';
import { ErrorCode } from '../../common/exceptions/error-codes';
import { EventProcessingError } from '../../common/exceptions/event-processing.exceptions';
import { backoffWithJitter, sleep } from '../../common/utils/sleep.util';
import { MetricsService } from '../metrics/metrics.service';
import { classifyDatabaseError } from './database-errors';
import { Prisma } from './generated/prisma/client';
import { PrismaService } from './prisma.service';

export type TransactionClient = Prisma.TransactionClient;

/** Ожидание свободного соединения и максимальная длительность интерактивной транзакции. */
const TRANSACTION_MAX_WAIT_MS = 5_000;
const TRANSACTION_TIMEOUT_MS = 15_000;
const RETRY_BASE_DELAY_MS = 20;
const RETRY_MAX_DELAY_MS = 500;

/**
 * Выполняет бизнес-операцию в одной транзакции PostgreSQL (READ COMMITTED, §21.7).
 *
 * При deadlock или serialization failure повторяется вся транзакция целиком,
 * ограниченное число раз и с небольшой случайной задержкой (§9.3, §21.6).
 */
@Injectable()
export class TransactionRunner {
  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
    @Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(TransactionRunner.name) private readonly logger: PinoLogger,
  ) {}

  async run<T>(operation: string, work: (tx: TransactionClient) => Promise<T>): Promise<T> {
    const maxRetries = this.config.database.transactionMaxRetries;

    for (let attempt = 1; ; attempt += 1) {
      const stopTimer = this.metrics.databaseTransactionDuration.startTimer({ operation });
      try {
        const result = await this.prisma.$transaction(work, {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          maxWait: TRANSACTION_MAX_WAIT_MS,
          timeout: TRANSACTION_TIMEOUT_MS,
        });
        stopTimer({ outcome: 'commit' });
        return result;
      } catch (error) {
        stopTimer({ outcome: 'rollback' });
        const kind = classifyDatabaseError(error);
        this.metrics.databaseTransactionFailures.inc({
          operation,
          error_code: errorCodeOf(error, kind),
        });

        if (kind === 'transaction-conflict' && attempt <= maxRetries) {
          const delayMs = backoffWithJitter(attempt, RETRY_BASE_DELAY_MS, RETRY_MAX_DELAY_MS);
          this.logger.warn(
            {
              operation,
              transactionAttempt: attempt,
              delayMs,
              errorCode: ErrorCode.DATABASE_TRANSACTION_FAILED,
            },
            'Transaction conflict, retrying the whole transaction',
          );
          await sleep(delayMs);
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Несколько запросов чтения в одной read-only транзакции REPEATABLE READ:
   * все они видят один снимок данных (§10.5, §21.7). Читающая транзакция
   * не получает serialization failure, поэтому повтор не нужен.
   *
   * Выполняется в пуле `api`: транзакции обработки событий не занимают его соединения (DEC-036).
   */
  async readSnapshot<T>(
    operation: string,
    work: (tx: TransactionClient) => Promise<T>,
  ): Promise<T> {
    const stopTimer = this.metrics.databaseTransactionDuration.startTimer({ operation });
    try {
      const result = await this.prisma.api.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
          return work(tx);
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
          maxWait: TRANSACTION_MAX_WAIT_MS,
          timeout: TRANSACTION_TIMEOUT_MS,
        },
      );
      stopTimer({ outcome: 'commit' });
      return result;
    } catch (error) {
      stopTimer({ outcome: 'rollback' });
      this.metrics.databaseTransactionFailures.inc({
        operation,
        error_code: errorCodeOf(error, classifyDatabaseError(error)),
      });
      throw error;
    }
  }
}

function errorCodeOf(error: unknown, kind: ReturnType<typeof classifyDatabaseError>): string {
  if (error instanceof EventProcessingError) {
    return error.code;
  }
  switch (kind) {
    case 'transaction-conflict':
      return ErrorCode.DATABASE_TRANSACTION_FAILED;
    case 'unavailable':
      return ErrorCode.DATABASE_UNAVAILABLE;
    case 'timeout':
      return ErrorCode.DATABASE_TIMEOUT;
    case 'constraint':
      return ErrorCode.DATABASE_CONSTRAINT_VIOLATION;
    default:
      return ErrorCode.UNEXPECTED_ERROR;
  }
}
