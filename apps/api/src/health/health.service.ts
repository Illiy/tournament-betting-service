import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';

import { PrismaService } from '../infrastructure/database/prisma.service';
import { MetricsService } from '../infrastructure/metrics/metrics.service';
import { RabbitMQService } from '../infrastructure/rabbitmq/rabbitmq.service';
import { HEALTH_PROFILE, type HealthProfile } from './health.constants';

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
 *
 * RabbitMQ — условие готовности только процесса, который потребляет сообщения (§22.5): Worker
 * готов, пока его consumer подписан на очередь. API сообщения не потребляет: без брокера
 * рейтинг и аутентификация работают, не проходит лишь публикация dev-tools (её результат —
 * PUBLISH_FAILED). Поэтому у API checks.rabbitmq — справочный: соединение публикации и
 * объявленная Worker-ом топология, — а готовность зависит только от PostgreSQL (DEC-073).
 */
@Injectable()
export class HealthService implements OnModuleInit, OnModuleDestroy {
  private shuttingDown = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly rabbitmq: RabbitMQService,
    private readonly metrics: MetricsService,
    @Inject(HEALTH_PROFILE) private readonly profile: HealthProfile = 'api',
  ) {}

  onModuleInit(): void {
    this.metrics.shutdownInProgress.set(0);
    this.metrics.onScrape(async () => {
      // app_ready — тот же ответ, что у GET /health/ready. app_dependency_up — доступность
      // зависимостей с точки зрения процесса: для PostgreSQL — SELECT 1, для RabbitMQ —
      // наличие соединения (подписку consumer'а Worker-а видно в метриках брокера и в app_ready).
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
    const consumes = this.profile === 'worker';
    const rabbitmq = consumes ? this.consumerStatus() : await this.publisherStatus();
    const ready = database === 'up' && (rabbitmq === 'up' || !consumes) && !this.shuttingDown;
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
   * API (справочно, на готовность не влияет): соединение, через которое идёт публикация
   * (dev-tools, §29.2), и топология. Её объявляет только Worker (у пользователя RabbitMQ API
   * нет права configure, §31.4): пока её нет, публиковать некуда (причина — в логе
   * RabbitMQService).
   */
  private async publisherStatus(): Promise<DependencyStatus> {
    if (!this.rabbitmq.isConnected()) {
      return 'down';
    }
    return (await this.rabbitmq.topologyReady()) ? 'up' : 'down';
  }

  /**
   * Worker потребляет сообщения, поэтому нужны и соединение, и активная подписка.
   * Пауза consumers из-за PostgreSQL — не отказ RabbitMQ: её показывает проверка database
   * и метрика app_consumers_paused. Пауза из-за неудачной публикации — отказ RabbitMQ (DEC-037).
   */
  private consumerStatus(): DependencyStatus {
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
