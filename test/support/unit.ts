import { type DynamicModule, Module } from '@nestjs/common';

import { type AppConfig, appConfig, loadAppConfig } from '../../src/config/configuration';

/**
 * Окружение unit-тестов: только значения, которые проходят проверку конфигурации.
 * Unit-тесты не подключаются ни к PostgreSQL, ни к RabbitMQ.
 */
export const UNIT_ENV: Readonly<Record<string, string>> = {
  NODE_ENV: 'test',
  SERVICE_NAME: 'tournament-betting-unit',
  LOG_LEVEL: 'info',
  DATABASE_URL: 'postgresql://unit_user:unit_secret@localhost:5432/unit_test',
  RABBITMQ_URL: 'amqp://unit_user:unit_secret@localhost:5672',
  RABBITMQ_MAX_RETRIES: '3',
  RABBITMQ_RETRY_DELAY_MS: '500',
  CURRENCY_RATES_USD: 'USD:1,EUR:1.08,THB:0.031,BTC:95000',
};

export function unitConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadAppConfig({ ...UNIT_ENV, ...overrides });
}

@Module({})
class UnitConfigModule {}

/** Глобальный провайдер appConfig.KEY без ConfigModule и .env-файлов. */
export function unitConfigModule(config: AppConfig = unitConfig()): DynamicModule {
  return {
    module: UnitConfigModule,
    global: true,
    providers: [{ provide: appConfig.KEY, useValue: config }],
    exports: [appConfig.KEY],
  };
}
