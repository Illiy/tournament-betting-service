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

/**
 * Integration и E2E тесты очищают общие таблицы и очереди, поэтому идут строго по одному
 * файлу: maxWorkers: 1 в конфигурации Jest. Эта проверка останавливает запуск, если число
 * worker'ов увеличили из командной строки (--maxWorkers): иначе файлы мешали бы друг другу.
 * При последовательном запуске Jest задаёт JEST_WORKER_ID=1.
 */
export function assertSerialRun(env: NodeJS.ProcessEnv = process.env): void {
  const worker = env.JEST_WORKER_ID;
  if (worker !== undefined && worker !== '1') {
    throw new Error(
      `Integration and E2E tests share one database and one broker and must run serially, ` +
        `but this is Jest worker ${worker}: do not pass --maxWorkers`,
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
