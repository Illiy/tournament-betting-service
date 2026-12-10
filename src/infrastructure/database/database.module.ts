import { Global, Module, type OnModuleInit } from '@nestjs/common';

import { MetricsService } from '../metrics/metrics.service';
import { type DatabasePoolName, PrismaService } from './prisma.service';
import { TransactionRunner } from './transaction-runner.service';

const DATABASE_POOL_NAMES: readonly DatabasePoolName[] = ['events', 'api'];

@Global()
@Module({
  providers: [PrismaService, TransactionRunner],
  exports: [PrismaService, TransactionRunner],
})
export class DatabaseModule implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
  ) {}

  onModuleInit(): void {
    // Состояние пулов соединений — для алерта DatabasePoolExhausted (§22.6, DEC-036).
    this.metrics.onScrape(() => {
      for (const name of DATABASE_POOL_NAMES) {
        const pool = this.prisma.poolOf(name);
        this.metrics.databasePoolConnections.set({ pool: name, state: 'total' }, pool.totalCount);
        this.metrics.databasePoolConnections.set({ pool: name, state: 'idle' }, pool.idleCount);
        this.metrics.databasePoolConnections.set(
          { pool: name, state: 'waiting' },
          pool.waitingCount,
        );
        this.metrics.databasePoolMaxConnections.set({ pool: name }, pool.options.max ?? 0);
      }
    });
  }
}
