import { type DynamicModule, Module } from '@nestjs/common';

import { HEALTH_PROFILE, type HealthProfile } from './health.constants';
import { HealthController } from './health.controller';
import { HealthService } from './health.service';

/**
 * GET /health/live и /health/ready (§22.5). Состав проверок readiness зависит от процесса:
 * HealthModule.forApi() — API, HealthModule.forWorker() — Worker. Импорт без вызова
 * (`HealthModule`) равен forApi().
 */
@Module({
  controllers: [HealthController],
  providers: [HealthService, { provide: HEALTH_PROFILE, useValue: 'api' satisfies HealthProfile }],
})
export class HealthModule {
  static forApi(): DynamicModule {
    return HealthModule.withProfile('api');
  }

  static forWorker(): DynamicModule {
    return HealthModule.withProfile('worker');
  }

  private static withProfile(profile: HealthProfile): DynamicModule {
    // Провайдер динамического модуля заменяет одноимённый провайдер из @Module().
    return { module: HealthModule, providers: [{ provide: HEALTH_PROFILE, useValue: profile }] };
  }
}
