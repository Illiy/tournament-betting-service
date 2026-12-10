import { execFileSync } from 'node:child_process';

import { redactCredentials } from '../../apps/api/src/common/utils/sanitize.util';
import { assertTestInfrastructure, loadTestEnv, PROJECT_ROOT } from './test-env';

/**
 * Перед integration и E2E тестами применяет миграции к тестовой БД —
 * той же командой, что и в production (`prisma migrate deploy`).
 */
export default function globalSetup(): void {
  loadTestEnv();
  assertTestInfrastructure();

  try {
    execFileSync(
      process.execPath,
      [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'],
      { cwd: PROJECT_ROOT, env: process.env, stdio: 'pipe' },
    );
  } catch (error) {
    const output = (error as { stderr?: Buffer; stdout?: Buffer }).stderr?.toString() ?? '';
    // Исходная ошибка не прикладывается как cause: её текст может содержать строку подключения.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      'Failed to apply migrations to the test database. Is the test infrastructure running?\n' +
        '  docker compose --profile test up -d --wait postgres-test rabbitmq-test\n' +
        redactCredentials(output),
    );
  }
}
