import { Global, Module, type OnModuleInit } from '@nestjs/common';

import { MetricsService } from '../metrics/metrics.service';
import { PrismaService } from './prisma.service';
import { TransactionRunner } from './transaction-runner.service';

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
    // Состояние пула соединений — для алерта DatabasePoolExhausted (§22.6).
    this.metrics.onScrape(() => {
      const { pool } = this.prisma;
      this.metrics.databasePoolConnections.set({ state: 'total' }, pool.totalCount);
      this.metrics.databasePoolConnections.set({ state: 'idle' }, pool.idleCount);
      this.metrics.databasePoolConnections.set({ state: 'waiting' }, pool.waitingCount);
      this.metrics.databasePoolMaxConnections.set(pool.options.max ?? 0);
    });
  }
}
