import { type ExecutionContext, Injectable, Module, SetMetadata } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  type ThrottlerLimitDetail,
  ThrottlerModule,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from '@nestjs/throttler';

import { ApiErrorCode, ApiException } from '../../common/filters/api-exception';
import { appConfig } from '../../config/configuration';
import { AuthMetrics, AuthMetricsModule, type RateLimitedEndpoint } from './auth.metrics';
import { PostgresThrottlerStorage } from './postgres-throttler.storage';

const RATE_LIMIT_ENDPOINT = 'iam:rateLimitEndpoint';

/** Имена лимитов: свой счётчик у каждой группы маршрутов. */
const AUTH_THROTTLER = 'auth';
const DEV_TOOLS_THROTTLER = 'devtools';

/** Dev-tools (§24.4): запросов в минуту с одного IP на маршрут. */
export const DEV_TOOLS_RATE_LIMIT = 60;
const DEV_TOOLS_RATE_LIMIT_TTL_MS = 60_000;

/**
 * Маршрут под rate limit; значение — label `endpoint` метрики auth_rate_limit_hits_total.
 * Маршрут без декоратора RateLimitGuard не ограничивает.
 */
export const RateLimit = (endpoint: RateLimitedEndpoint): MethodDecorator & ClassDecorator =>
  SetMetadata(RATE_LIMIT_ENDPOINT, endpoint);

const endpointOf = (context: ExecutionContext): RateLimitedEndpoint | undefined =>
  (Reflect.getMetadata(RATE_LIMIT_ENDPOINT, context.getHandler()) ??
    Reflect.getMetadata(RATE_LIMIT_ENDPOINT, context.getClass())) as
    RateLimitedEndpoint | undefined;

const throttlerOf = (context: ExecutionContext): string | undefined => {
  const endpoint = endpointOf(context);
  if (!endpoint) {
    return undefined;
  }
  return endpoint === 'dev_tools' ? DEV_TOOLS_THROTTLER : AUTH_THROTTLER;
};

/**
 * Лимиты (§23.11): register/login/refresh — config.auth.rateLimitMaxAttempts за
 * config.auth.rateLimitTtlSeconds с одного IP на каждый маршрут; dev-tools — свой лимит.
 *
 * Счётчики — в PostgreSQL (PostgresThrottlerStorage): общие для всех экземпляров API.
 * IP — `req.ip`: за обратным прокси его определяет настройка TRUST_PROXY (`trust proxy`
 * Express), иначе все клиенты получили бы один адрес прокси.
 */
export const throttlerOptions = (
  config: ConfigType<typeof appConfig>,
  storage?: ThrottlerStorage,
): ThrottlerModuleOptions => ({
  // Заголовки X-RateLimit-* не нужны; Retry-After ставит AllExceptionsFilter.
  setHeaders: false,
  ...(storage ? { storage } : {}),
  throttlers: [
    {
      name: AUTH_THROTTLER,
      ttl: config.auth.rateLimitTtlSeconds * 1000,
      limit: config.auth.rateLimitMaxAttempts,
      skipIf: (context) => throttlerOf(context) !== AUTH_THROTTLER,
    },
    {
      name: DEV_TOOLS_THROTTLER,
      ttl: DEV_TOOLS_RATE_LIMIT_TTL_MS,
      limit: DEV_TOOLS_RATE_LIMIT,
      skipIf: (context) => throttlerOf(context) !== DEV_TOOLS_THROTTLER,
    },
  ],
});

/** Rate limit маршрутов с @RateLimit(): превышение → 429 RATE_LIMITED и метрика. */
@Injectable()
export class RateLimitGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storage: ThrottlerStorage,
    reflector: Reflector,
    private readonly authMetrics: AuthMetrics,
  ) {
    super(options, storage, reflector);
  }

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http' || !endpointOf(context)) {
      return true;
    }
    return super.canActivate(context);
  }

  protected override throwThrottlingException(
    context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ): Promise<void> {
    this.authMetrics.rateLimitHits.inc({ endpoint: endpointOf(context) ?? 'login' });
    throw new ApiException(
      429,
      ApiErrorCode.RATE_LIMITED,
      'Too many requests, try again later',
      [],
      Math.max(1, detail.timeToBlockExpire),
    );
  }
}

/** Хранилище счётчиков в PostgreSQL: провайдер для фабрики ThrottlerModule. */
@Module({
  providers: [PostgresThrottlerStorage],
  exports: [PostgresThrottlerStorage],
})
export class RateLimitStorageModule {}

/** ThrottlerModule (глобальный) + guard; подключают AuthModule и DevToolsModule. */
@Module({
  imports: [
    AuthMetricsModule,
    ThrottlerModule.forRootAsync({
      imports: [RateLimitStorageModule],
      inject: [appConfig.KEY, PostgresThrottlerStorage],
      useFactory: (config: ConfigType<typeof appConfig>, storage: PostgresThrottlerStorage) =>
        throttlerOptions(config, storage),
    }),
  ],
  providers: [RateLimitGuard],
  exports: [RateLimitGuard, AuthMetricsModule],
})
export class RateLimitModule {}
