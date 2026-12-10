import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';

import { PrismaService } from '../infrastructure/database/prisma.service';
import { MetricsService } from '../infrastructure/metrics/metrics.service';
import { RabbitMQService } from '../infrastructure/rabbitmq/rabbitmq.service';

export type DependencyStatus = 'up' | 'down';

export interface ReadinessReport {
  status: 'ok' | 'error';
  checks: {
    database: DependencyStatus;
    rabbitmq: DependencyStatus;
    shutdown: 'running' | 'in_progress';
  };
}

const DATABASE_CHECK_TIMEOUT_MS = 2_000;

/**
 * Liveness и readiness (§22.5). Ответ содержит только статусы:
 * без адресов, учётных данных и текстов ошибок.
 */
@Injectable()
export class HealthService implements OnModuleInit, OnModuleDestroy {
  private shuttingDown = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly rabbitmq: RabbitMQService,
    private readonly metrics: MetricsService,
  ) {}

  onModuleInit(): void {
    this.metrics.shutdownInProgress.set(0);
    this.metrics.onScrape(async () => {
      // app_ready — тот же ответ, что у GET /health/ready. app_dependency_up — доступность
      // зависимостей с точки зрения приложения: для PostgreSQL — SELECT 1, для RabbitMQ —
      // наличие соединения (подписки consumers видны в метриках брокера и в app_ready).
      const report = await this.readiness();
      this.metrics.ready.set(report.status === 'ok' ? 1 : 0);
      this.metrics.dependencyUp.set(
        { dependency: 'postgres' },
        report.checks.database === 'up' ? 1 : 0,
      );
      this.metrics.dependencyUp.set(
        { dependency: 'rabbitmq' },
        this.rabbitmq.isConnected() ? 1 : 0,
      );
    });
  }

  /** Остановка началась: readiness сразу перестаёт пропускать новую работу. */
  onModuleDestroy(): void {
    this.shuttingDown = true;
    this.metrics.shutdownInProgress.set(1);
  }

  async readiness(): Promise<ReadinessReport> {
    const database = await this.databaseStatus();
    const rabbitmq = this.rabbitmqStatus();
    const ready = database === 'up' && rabbitmq === 'up' && !this.shuttingDown;
    return {
      status: ready ? 'ok' : 'error',
      checks: { database, rabbitmq, shutdown: this.shuttingDown ? 'in_progress' : 'running' },
    };
  }

  /** Проверка идёт через пул API: занятый обработкой событий пул не делает сервис «неготовым». */
  private async databaseStatus(): Promise<DependencyStatus> {
    try {
      await withTimeout(this.prisma.api.$queryRaw`SELECT 1`, DATABASE_CHECK_TIMEOUT_MS);
      return 'up';
    } catch {
      return 'down';
    }
  }

  /**
   * Процесс потребляет сообщения, поэтому нужны и соединение, и активные подписки.
   * Пауза consumers из-за PostgreSQL — не отказ RabbitMQ: её показывает проверка database
   * и метрика app_consumers_paused. Пауза из-за неудачной публикации — отказ RabbitMQ (DEC-037).
   */
  private rabbitmqStatus(): DependencyStatus {
    if (!this.rabbitmq.isConnected()) {
      return 'down';
    }
    switch (this.rabbitmq.consumerState()) {
      case 'active':
        return 'up';
      case 'paused':
        return this.rabbitmq.pausedFor().includes('publisher') ? 'down' : 'up';
      default:
        return 'down';
    }
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}
