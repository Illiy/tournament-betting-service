import { type DynamicModule, Global, Module } from '@nestjs/common';

import { METRICS_SERVER_OPTIONS, type MetricsServerOptions, MetricsServer } from './metrics.server';
import { MetricsService } from './metrics.service';

/** API: /metrics на METRICS_PORT (9464). */
const API_METRICS: MetricsServerOptions = {
  component: 'api',
  port: (config) => config.metricsPort,
};

/** Worker: /metrics на WORKER_METRICS_PORT (9465). */
const WORKER_METRICS: MetricsServerOptions = {
  component: 'worker',
  port: (config) => config.worker.metricsPort,
};

/**
 * Метрики процесса (§22.3) и отдельный HTTP-сервер `GET /metrics`. У API и Worker свои порты:
 * MetricsModule.forApi() / MetricsModule.forWorker(). Импорт без вызова (`MetricsModule`)
 * равен forApi(). Какой процесс отдал метрики, Prometheus отмечает меткой component цели
 * (infrastructure/prometheus/prometheus.yml): имена и метки серий у процессов одинаковые.
 */
@Global()
@Module({
  providers: [
    MetricsService,
    MetricsServer,
    { provide: METRICS_SERVER_OPTIONS, useValue: API_METRICS },
  ],
  exports: [MetricsService, MetricsServer],
})
export class MetricsModule {
  static forApi(): DynamicModule {
    return MetricsModule.withOptions(API_METRICS);
  }

  static forWorker(): DynamicModule {
    return MetricsModule.withOptions(WORKER_METRICS);
  }

  private static withOptions(options: MetricsServerOptions): DynamicModule {
    // Провайдер динамического модуля заменяет одноимённый провайдер из @Module().
    return {
      module: MetricsModule,
      providers: [{ provide: METRICS_SERVER_OPTIONS, useValue: options }],
    };
  }
}
