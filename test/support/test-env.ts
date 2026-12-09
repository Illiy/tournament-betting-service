import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** Корень проекта: тесты запускаются из него, но путь не должен зависеть от cwd. */
export const PROJECT_ROOT = resolve(__dirname, '..', '..');

/**
 * Загружает .env.test. Уже заданные переменные окружения (например, в CI) не перезаписываются.
 */
export function loadTestEnv(): void {
  process.env.NODE_ENV ??= 'test';
  const file = resolve(PROJECT_ROOT, '.env.test');
  if (existsSync(file)) {
    process.loadEnvFile(file);
  }
}

/**
 * Защита от запуска разрушающих тестов против данных разработки:
 * тесты очищают таблицы и очереди, поэтому работают только с инфраструктурой *_test.
 */
export function assertTestInfrastructure(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'test') {
    throw new Error(`Tests require NODE_ENV=test, got "${env.NODE_ENV ?? ''}"`);
  }

  const database = parseUrl('DATABASE_URL', env.DATABASE_URL);
  const databaseName = decodeURIComponent(database.pathname.replace(/^\//, ''));
  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Refusing to run tests against database "${databaseName}": its name must end with _test`,
    );
  }

  const broker = parseUrl('RABBITMQ_URL', env.RABBITMQ_URL);
  const brokerUser = decodeURIComponent(broker.username);
  if (!brokerUser.endsWith('_test')) {
    throw new Error(
      `Refusing to run tests against RabbitMQ user "${brokerUser}": it must end with _test`,
    );
  }
}

function parseUrl(name: string, value: string | undefined): URL {
  if (!value) {
    throw new Error(`${name} is not set: see .env.test`);
  }
  try {
    return new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
}
