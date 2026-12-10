import { Injectable } from '@nestjs/common';

import { Prisma } from '../../infrastructure/database/generated/prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';

const TRANSACTION_MAX_WAIT_MS = 5_000;
const TRANSACTION_TIMEOUT_MS = 10_000;

/**
 * Транзакции IAM (регистрация, сессии, блокировка) в пуле `api`: HTTP API не конкурирует за
 * соединения с обработкой событий (DEC-036). READ COMMITTED; гонки решают ограничения БД
 * (уникальный email), блокировки строк (FOR UPDATE) и условные UPDATE.
 */
@Injectable()
export class IamTransactions {
  constructor(private readonly prisma: PrismaService) {}

  run<T>(work: (tx: TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.api.$transaction(work, {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: TRANSACTION_MAX_WAIT_MS,
      timeout: TRANSACTION_TIMEOUT_MS,
    });
  }
}
