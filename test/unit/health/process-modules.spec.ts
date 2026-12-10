import { type DynamicModule, Global, Module, type Type, type ValueProvider } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import type { AppConfig } from '../../../apps/api/src/config/configuration';
import { HealthModule } from '../../../apps/api/src/health/health.module';
import { HealthService } from '../../../apps/api/src/health/health.service';
import { PrismaService } from '../../../apps/api/src/infrastructure/database/prisma.service';
import { MetricsModule } from '../../../apps/api/src/infrastructure/metrics/metrics.module';
import {
  METRICS_SERVER_OPTIONS,
  type MetricsServerOptions,
} from '../../../apps/api/src/infrastructure/metrics/metrics.server';
import { MetricsService } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import { RabbitMQService } from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';

/** Глобальные зависимости HealthService в процессе: соединение есть, подписок нет (как у API). */
@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: { api: { $queryRaw: () => Promise.resolve([]) } } },
    {
      provide: RabbitMQService,
      useValue: {
        isConnected: () => true,
        topologyReady: () => Promise.resolve(true),
        consumerState: () => 'inactive',
        pausedFor: () => [],
      },
    },
    { provide: MetricsService, useValue: new MetricsService() },
  ],
  exports: [PrismaService, RabbitMQService, MetricsService],
})
class ProcessDependencies {}

function metricsOptions(module: DynamicModule): MetricsServerOptions {
  const provider = (module.providers ?? []).find(
    (candidate): candidate is ValueProvider =>
      typeof candidate === 'object' &&
      'provide' in candidate &&
      candidate.provide === METRICS_SERVER_OPTIONS,
  );
  if (!provider) {
    throw new Error('Metrics server options are not registered');
  }
  return provider.useValue as MetricsServerOptions;
}

/**
 * Модули health и метрик общие для API и Worker (§4.1), а проверки readiness и порт /metrics
 * у процессов разные (§22.5): API — METRICS_PORT, Worker — WORKER_METRICS_PORT.
 */
describe('Per-process health and metrics modules', () => {
  it('serves API metrics on METRICS_PORT and worker metrics on WORKER_METRICS_PORT', () => {
    const config = { metricsPort: 9464, worker: { metricsPort: 9465 } } as AppConfig;
    const api = metricsOptions(MetricsModule.forApi());
    const worker = metricsOptions(MetricsModule.forWorker());

    expect([api.component, api.port(config)]).toEqual(['api', 9464]);
    expect([worker.component, worker.port(config)]).toEqual(['worker', 9465]);
  });

  it.each<[string, Type | DynamicModule, 'ok' | 'error']>([
    // API готов без consumers: соединения с брокером достаточно для публикации.
    ['HealthModule (imported as is)', HealthModule, 'ok'],
    ['HealthModule.forApi()', HealthModule.forApi(), 'ok'],
    // Worker без подписки на очередь не готов: сообщения никто не обрабатывает.
    ['HealthModule.forWorker()', HealthModule.forWorker(), 'error'],
  ])('%s reports %s while connected without a consumer', async (_name, module, status) => {
    const moduleRef = await Test.createTestingModule({
      imports: [ProcessDependencies, module],
    }).compile();

    await expect(moduleRef.get(HealthService).readiness()).resolves.toMatchObject({ status });
    await moduleRef.close();
  });
});
