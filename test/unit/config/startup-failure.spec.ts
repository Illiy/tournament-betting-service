import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const PROJECT_ROOT = join(__dirname, '..', '..', '..');

/**
 * Запуск настоящих точек входа API и Worker с неверной конфигурацией: одна строка JSON в stderr,
 * как у остальных логов, без текстового вывода Nest, код выхода 1. Конфигурация проверяется
 * до подключения к PostgreSQL и RabbitMQ, поэтому тест не требует инфраструктуры.
 */
describe('Application startup with an invalid configuration', () => {
  it.each([
    ['API', 'apps/api/src/main.ts', 'Application failed to start'],
    ['Worker', 'apps/worker/src/main.ts', 'Worker failed to start'],
  ])(
    '%s writes one JSON line to stderr and exits with code 1',
    (_name: string, entry: string, message: string) => {
      const result = spawnSync(
        process.execPath,
        ['--require', 'ts-node/register/transpile-only', entry],
        {
          cwd: PROJECT_ROOT,
          // Переменная окружения важнее значения из .env: конфигурация неверна в любом случае.
          env: {
            PATH: process.env.PATH,
            NODE_ENV: 'production',
            RABBITMQ_PREFETCH: 'abc',
            DATABASE_URL: 'postgresql://startup_user:startup_secret@127.0.0.1:1/startup_db',
          },
          encoding: 'utf8',
          timeout: 60_000,
        },
      );

      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      const lines = result.stderr.trim().split('\n');
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0] as string) as Record<string, unknown>;
      expect(record).toMatchObject({
        level: 'fatal',
        message,
        errorName: 'Error',
      });
      expect(record.errorMessage).toContain('"RABBITMQ_PREFETCH" must be a number');
      expect(result.stderr).not.toContain('startup_secret');
    },
    60_000,
  );
});
