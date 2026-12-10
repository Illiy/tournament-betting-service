// Пользователи RabbitMQ процессов API, Worker и CLI с минимальными правами (§31.4).
//
// Идемпотентно создаёт или обновляет пользователей и их права через management API брокера.
// Запускается сервисом rabbitmq-users при каждом `docker compose up` (как db-users для
// PostgreSQL): пароли из .env применяются и к уже существующему брокеру. Права берутся из
// permissions.json рядом со скриптом (или из файла PERMISSIONS_FILE) — единственного места,
// где они описаны. Зависимостей нет: только Node.js 22 (fetch).
//
// Переменные окружения:
//   RABBITMQ_MANAGEMENT_API               адрес management API без учётных данных
//                                         (http://rabbitmq:15672)
//   RABBITMQ_ADMIN_USER, _ADMIN_PASSWORD  администратор брокера: только для этого скрипта
//   RABBITMQ_<ACCOUNT>_USER, _PASSWORD    пользователи процессов: ACCOUNT — API, WORKER, CLI
//   RABBITMQ_MANAGEMENT_WAIT_SECONDS      сколько ждать management API (по умолчанию 60)
//
// Пароли нигде не печатаются. Код выхода 0 — пользователи и права совпадают с permissions.json.

import { readFileSync } from 'node:fs';

const REQUEST_TIMEOUT_MS = 5_000;
const RETRY_INTERVAL_MS = 2_000;
// Пароль подставляется в RABBITMQ_URL (amqp://user:password@host): символы, которые пришлось
// бы кодировать в URL, не допускаются. Сгенерировать: openssl rand -hex 24
const PASSWORD_PATTERN = /^[A-Za-z0-9._~-]{12,}$/;
const USER_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

class UsageError extends Error {}

function env(name) {
  return (process.env[name] ?? '').trim();
}

function required(name, hint) {
  const value = env(name);
  if (value === '') {
    throw new UsageError(`${name} is not set${hint ? `: ${hint}` : ''}`);
  }
  return value;
}

/** Права из permissions.json: для каждого аккаунта configure, write и read — строки regex. */
function loadPermissions() {
  const file = env('PERMISSIONS_FILE') || new URL('./permissions.json', import.meta.url);
  const definition = JSON.parse(readFileSync(file, 'utf8'));
  const accounts = Object.entries(definition.accounts ?? {});
  if (typeof definition.vhost !== 'string' || accounts.length === 0) {
    throw new UsageError('permissions.json must define "vhost" and "accounts"');
  }
  for (const [account, permissions] of accounts) {
    for (const kind of ['configure', 'write', 'read']) {
      const pattern = permissions[kind];
      if (typeof pattern !== 'string' || !pattern.startsWith('^') || !pattern.endsWith('$')) {
        throw new UsageError(`permissions.json: ${account}.${kind} must be an anchored regex`);
      }
      new RegExp(pattern); // синтаксис: ошибка здесь, а не у брокера
    }
  }
  return { vhost: definition.vhost, accounts };
}

/** Учётные данные аккаунтов из окружения: RABBITMQ_<ACCOUNT>_USER и _PASSWORD. */
function accountCredentials(accounts, adminUser) {
  const credentials = accounts.map(([account, permissions]) => {
    const prefix = `RABBITMQ_${account.toUpperCase()}`;
    const user = required(`${prefix}_USER`);
    if (!USER_PATTERN.test(user)) {
      throw new UsageError(`${prefix}_USER must match ${USER_PATTERN}`);
    }
    const password = required(
      `${prefix}_PASSWORD`,
      'set it in .env (see .env.example); generate: openssl rand -hex 24',
    );
    if (!PASSWORD_PATTERN.test(password)) {
      throw new UsageError(
        `${prefix}_PASSWORD must be at least 12 characters of [A-Za-z0-9._~-] ` +
          '(it is used in an amqp:// URL); generate: openssl rand -hex 24',
      );
    }
    return { account, user, password, permissions };
  });
  // Общий пользователь получил бы права всех аккаунтов и обесценил бы разделение.
  const names = [adminUser, ...credentials.map((entry) => entry.user)];
  if (new Set(names).size !== names.length) {
    throw new UsageError('RabbitMQ users of the admin, API, Worker and CLI must all differ');
  }
  return credentials;
}

function managementClient(baseUrl, user, password) {
  const authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  return async (method, path, body) => {
    const response = await fetch(new URL(path, baseUrl), {
      method,
      headers: {
        authorization,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
  };
}

/** Ждёт management API: брокер мог только что запуститься. */
async function waitForManagement(request, waitSeconds) {
  const deadline = Date.now() + waitSeconds * 1_000;
  for (;;) {
    let reason;
    try {
      const response = await request('GET', '/api/whoami');
      if (response.status === 200) {
        if (!String(response.body?.tags ?? '').includes('administrator')) {
          throw new UsageError('RABBITMQ_ADMIN_USER must have the administrator tag');
        }
        return;
      }
      if (response.status === 401) {
        throw new UsageError(
          'RabbitMQ rejected the admin credentials (RABBITMQ_DEFAULT_USER / RABBITMQ_DEFAULT_PASS ' +
            'in .env): the broker creates its admin only on the first start with an empty volume',
        );
      }
      reason = `HTTP ${response.status}`;
    } catch (error) {
      if (error instanceof UsageError) {
        throw error;
      }
      reason = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() >= deadline) {
      throw new Error(`RabbitMQ management API is not available: ${reason}`);
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL_MS));
  }
}

async function expectOk(responsePromise, what) {
  const response = await responsePromise;
  if (response.status < 200 || response.status >= 300) {
    const reason = response.body?.reason ?? response.body?.error ?? '';
    throw new Error(`${what} failed: HTTP ${response.status} ${reason}`.trim());
  }
  return response;
}

async function main() {
  const { vhost, accounts } = loadPermissions();
  const baseUrl = required('RABBITMQ_MANAGEMENT_API', 'e.g. http://rabbitmq:15672');
  const adminUser = required('RABBITMQ_ADMIN_USER');
  const adminPassword = required(
    'RABBITMQ_ADMIN_PASSWORD',
    'set RABBITMQ_DEFAULT_PASS in .env (see .env.example)',
  );
  const credentials = accountCredentials(accounts, adminUser);
  const waitSeconds = Number.parseInt(env('RABBITMQ_MANAGEMENT_WAIT_SECONDS') || '60', 10);

  const request = managementClient(baseUrl, adminUser, adminPassword);
  await waitForManagement(request, waitSeconds);

  const vhostPath = encodeURIComponent(vhost);
  for (const { account, user, password, permissions } of credentials) {
    const userPath = encodeURIComponent(user);
    // Без тегов: management UI и HTTP API пользователям процессов не нужны.
    await expectOk(
      request('PUT', `/api/users/${userPath}`, { password, tags: '' }),
      `RabbitMQ user ${user}`,
    );
    const expected = {
      configure: permissions.configure,
      write: permissions.write,
      read: permissions.read,
    };
    await expectOk(
      request('PUT', `/api/permissions/${vhostPath}/${userPath}`, expected),
      `Permissions of ${user}`,
    );
    // Topic permissions (права по routing key) не задаются: без них брокер разрешает любой ключ.
    const stored = (
      await expectOk(
        request('GET', `/api/permissions/${vhostPath}/${userPath}`),
        `Permissions of ${user}`,
      )
    ).body;
    for (const kind of ['configure', 'write', 'read']) {
      if (stored?.[kind] !== expected[kind]) {
        throw new Error(`Permissions of ${user} were not applied: ${kind} is "${stored?.[kind]}"`);
      }
    }
    process.stdout.write(
      `RabbitMQ ${account} user "${user}" on vhost "${vhost}": ` +
        `configure ${expected.configure}  write ${expected.write}  read ${expected.read}\n`,
    );
  }
}

main().catch((error) => {
  process.stderr.write(`rabbitmq-users: ${error instanceof Error ? error.message : error}\n`);
  process.exit(1);
});
