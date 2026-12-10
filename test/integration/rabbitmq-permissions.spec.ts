import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { type ChannelModel, type ConfirmChannel, connect } from 'amqplib';
import type { PinoLogger } from 'nestjs-pino';

import { loadAppConfig } from '../../apps/api/src/config/configuration';
import {
  ALL_DEAD_LETTER_QUEUES,
  BET_DEAD_LETTER_EXCHANGE,
  BET_EVENTS_EXCHANGE,
  BET_EVENTS_QUEUE,
  BET_RETRY_EXCHANGE,
  DEAD_LETTER_QUEUES,
  DEAD_LETTER_ROUTING_KEYS,
  ROUTING_KEYS,
  retryQueueNames,
  retryRoutingKey,
} from '../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import { RabbitMQService } from '../../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import {
  assertTopology,
  type TopologyMode,
  TopologyNotDeclaredError,
  verifyTopology,
} from '../../apps/api/src/infrastructure/rabbitmq/rabbitmq.topology';
import { BrokerProbe, testRetryDelaysMs } from '../support/broker';
import { PROJECT_ROOT } from '../support/test-env';
import { eventually } from '../support/wait';

const execFileAsync = promisify(execFile);

const DEFINITION = JSON.parse(
  readFileSync(join(PROJECT_ROOT, 'infrastructure', 'rabbitmq', 'permissions.json'), 'utf8'),
) as {
  vhost: string;
  accounts: Record<string, { configure: string; write: string; read: string }>;
};

type Account = 'api' | 'worker' | 'cli';
const ACCOUNTS: readonly Account[] = ['api', 'worker', 'cli'];

/** Администратор тестового брокера (RABBITMQ_URL из .env.test): только для подготовки. */
const ADMIN = new URL(process.env.RABBITMQ_URL ?? 'amqp://localhost');
/** Management API тестового брокера: профиль test docker-compose и CI публикуют его на 55673. */
const MANAGEMENT_API = process.env.RABBITMQ_MANAGEMENT_API ?? `http://${ADMIN.hostname}:55673`;

const SUFFIX = randomBytes(4).toString('hex');
const CREDENTIALS = Object.fromEntries(
  ACCOUNTS.map((account) => [
    account,
    { user: `perm_${account}_${SUFFIX}_test`, password: randomBytes(18).toString('hex') },
  ]),
) as Record<Account, { user: string; password: string }>;

function amqpUrl(account: Account): string {
  const url = new URL(ADMIN.href);
  url.username = CREDENTIALS[account].user;
  url.password = CREDENTIALS[account].password;
  return url.href;
}

/** Пользователи создаются тем же скриптом и с теми же правами, что в docker compose. */
async function createUsers(): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RABBITMQ_MANAGEMENT_API: MANAGEMENT_API,
    RABBITMQ_ADMIN_USER: decodeURIComponent(ADMIN.username),
    RABBITMQ_ADMIN_PASSWORD: decodeURIComponent(ADMIN.password),
    RABBITMQ_MANAGEMENT_WAIT_SECONDS: '30',
  };
  for (const account of ACCOUNTS) {
    env[`RABBITMQ_${account.toUpperCase()}_USER`] = CREDENTIALS[account].user;
    env[`RABBITMQ_${account.toUpperCase()}_PASSWORD`] = CREDENTIALS[account].password;
  }
  const { stdout } = await execFileAsync(
    process.execPath,
    [join(PROJECT_ROOT, 'infrastructure', 'rabbitmq', 'users.mjs')],
    { env, timeout: 60_000 },
  );
  return stdout;
}

async function management(method: 'GET' | 'DELETE', path: string): Promise<Response> {
  const auth = Buffer.from(
    `${decodeURIComponent(ADMIN.username)}:${decodeURIComponent(ADMIN.password)}`,
  ).toString('base64');
  return fetch(`${MANAGEMENT_API}${path}`, { method, headers: { authorization: `Basic ${auth}` } });
}

type Outcome = 'ok' | 'refused';

/**
 * Операция на отдельном канале: 'ok' или 'refused' (брокер закрыл канал с 403 ACCESS_REFUSED).
 * Любой другой отказ — ошибка теста.
 */
async function attempt(
  connection: ChannelModel,
  operation: (channel: ConfirmChannel) => Promise<unknown>,
): Promise<Outcome> {
  const channel = await connection.createConfirmChannel();
  let refusal: (Error & { code?: number }) | undefined;
  const closed = new Promise<void>((resolve) => channel.once('close', () => resolve()));
  channel.on('error', (error: Error & { code?: number }) => {
    refusal = error;
  });
  try {
    await operation(channel);
    await channel.close();
    return 'ok';
  } catch (error) {
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
    const failure = (refusal ?? error) as Error & { code?: number };
    if (failure.code === 403 || (error as Error & { code?: number }).code === 403) {
      return 'refused';
    }
    throw error;
  }
}

/** Публикация с подтверждением: отказ в праве write приходит закрытием канала. */
function publish(
  channel: ConfirmChannel,
  exchange: string,
  routingKey: string,
  body = '{}',
): Promise<void> {
  return new Promise((resolve, reject) => {
    channel.publish(
      exchange,
      routingKey,
      Buffer.from(body),
      { messageId: randomUUID(), persistent: true },
      (error) => (error ? reject(error as Error) : resolve()),
    );
  });
}

const logger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
} as unknown as PinoLogger;

/** RabbitMQService процесса с пользователем этого процесса и его режимом топологии. */
function service(account: Account, mode: TopologyMode): RabbitMQService {
  const config = loadAppConfig({ ...process.env, RABBITMQ_URL: amqpUrl(account) }, 'worker');
  return new RabbitMQService(config, logger, mode);
}

async function stop(rabbitmq: RabbitMQService | undefined): Promise<void> {
  if (rabbitmq) {
    await rabbitmq.onModuleDestroy();
    await rabbitmq.onApplicationShutdown();
  }
}

/**
 * Права пользователей RabbitMQ процессов (§31.4): API только публикует, Worker объявляет
 * топологию, потребляет и публикует в retry и DLQ, CLI читает DLQ и возвращает события.
 * Пользователи и права — из infrastructure/rabbitmq/permissions.json через users.mjs.
 */
describe('RabbitMQ permissions of the API, Worker and CLI users', () => {
  const retryDelays = testRetryDelaysMs();
  const connections: Partial<Record<Account | 'admin', ChannelModel>> = {};
  let api: RabbitMQService | undefined;
  let worker: RabbitMQService | undefined;
  let cli: RabbitMQService | undefined;

  const as = (account: Account | 'admin'): ChannelModel => {
    const connection = connections[account];
    if (!connection) {
      throw new Error(`No connection for ${account}`);
    }
    return connection;
  };

  beforeAll(async () => {
    const created = await createUsers();
    for (const account of ACCOUNTS) {
      expect(created).toContain(`RabbitMQ ${account} user "${CREDENTIALS[account].user}"`);
    }
    connections.admin = await connect(ADMIN.href);
    connections.admin.on('error', () => undefined);
    // Брокер без топологии: её объявит Worker своим пользователем, как в docker compose.
    const channel = await connections.admin.createChannel();
    for (const queue of [
      BET_EVENTS_QUEUE,
      ...retryQueueNames(retryDelays),
      ...ALL_DEAD_LETTER_QUEUES,
    ]) {
      await channel.deleteQueue(queue);
    }
    for (const exchange of [BET_EVENTS_EXCHANGE, BET_RETRY_EXCHANGE, BET_DEAD_LETTER_EXCHANGE]) {
      await channel.deleteExchange(exchange);
    }
    await channel.close();
    for (const account of ACCOUNTS) {
      const connection = await connect(amqpUrl(account));
      connection.on('error', () => undefined);
      connections[account] = connection;
    }
  }, 90_000);

  afterAll(async () => {
    await stop(api);
    await stop(worker);
    await stop(cli);
    for (const connection of Object.values(connections)) {
      await connection?.close().catch(() => undefined);
    }
    for (const account of ACCOUNTS) {
      await management('DELETE', `/api/users/${encodeURIComponent(CREDENTIALS[account].user)}`);
    }
    // Следующие тесты получают полную топологию и пустые очереди.
    const probe = await BrokerProbe.open();
    await probe.purgeAll();
    await probe.close();
  }, 60_000);

  it('applies the permissions from the single definition, without management tags', async () => {
    for (const account of ACCOUNTS) {
      const user = encodeURIComponent(CREDENTIALS[account].user);
      const permissions = (await (
        await management('GET', `/api/users/${user}/permissions`)
      ).json()) as Record<string, string>[];
      const { configure, write, read } = DEFINITION.accounts[account] ?? {};

      expect(
        permissions.map((entry) => [entry.vhost, entry.configure, entry.write, entry.read]),
      ).toEqual([[DEFINITION.vhost, configure, write, read]]);
      const { tags } = (await (await management('GET', `/api/users/${user}`)).json()) as {
        tags: unknown;
      };
      expect(tags).toEqual([]);
    }
  });

  describe('before the Worker declares the topology', () => {
    it('keeps the API not ready and explains why instead of failing on its own', async () => {
      api = service('api', 'verify');
      api.onModuleInit();

      await expect(api.waitForConnection(3_000)).rejects.toThrow(TopologyNotDeclaredError);
      expect(api.isConnected()).toBe(true);
      await expect(api.topologyReady()).resolves.toBe(false);
    });

    it('does not let the API or the CLI declare it', async () => {
      for (const account of ['api', 'cli'] as const) {
        expect(await attempt(as(account), (channel) => assertTopology(channel, retryDelays))).toBe(
          'refused',
        );
      }
    });
  });

  describe('Worker', () => {
    it('declares the whole topology with its own user', async () => {
      worker = service('worker', 'declare');
      worker.onModuleInit();
      await worker.waitForConnection(10_000);

      expect(await attempt(as('worker'), (channel) => assertTopology(channel, retryDelays))).toBe(
        'ok',
      );
      expect(await attempt(as('worker'), (channel) => verifyTopology(channel))).toBe('ok');
    });

    it('consumes bet.events.queue and publishes copies to bet.retry and bet.dlx', async () => {
      expect(
        await attempt(as('worker'), async (channel) => {
          const { consumerTag } = await channel.consume(BET_EVENTS_QUEUE, () => undefined);
          await channel.cancel(consumerTag);
        }),
      ).toBe('ok');
      expect(
        await attempt(as('worker'), (channel) =>
          publish(channel, BET_RETRY_EXCHANGE, retryRoutingKey(retryDelays[0] ?? 300)),
        ),
      ).toBe('ok');
      expect(
        await attempt(as('worker'), (channel) =>
          publish(
            channel,
            BET_DEAD_LETTER_EXCHANGE,
            DEAD_LETTER_ROUTING_KEYS[ROUTING_KEYS.settled],
          ),
        ),
      ).toBe('ok');
    });

    it('cannot read the DLQs or touch foreign resources', async () => {
      for (const queue of ALL_DEAD_LETTER_QUEUES) {
        expect(await attempt(as('worker'), (channel) => channel.get(queue))).toBe('refused');
      }
      expect(await attempt(as('worker'), (channel) => channel.assertQueue('foreign.queue'))).toBe(
        'refused',
      );
      expect(await attempt(as('worker'), (channel) => publish(channel, '', BET_EVENTS_QUEUE))).toBe(
        'refused',
      );
    });
  });

  describe('API Producer', () => {
    it('becomes ready once the topology is in place and publishes to bet.events', async () => {
      const ready = api;
      if (!ready) {
        throw new Error('API service is not started');
      }
      await eventually(async () => expect(await ready.topologyReady()).toBe(true), {
        timeoutMs: 20_000,
        intervalMs: 500,
      });
      await ready.waitForConnection(10_000);
      await ready.publishEvent(ROUTING_KEYS.settled, Buffer.from('{}'), {
        messageId: randomUUID(),
      });

      const probe = await as('admin').createChannel();
      await eventually(async () =>
        expect((await probe.checkQueue(BET_EVENTS_QUEUE)).messageCount).toBe(1),
      );
      await probe.purgeQueue(BET_EVENTS_QUEUE);
      await probe.close();
      await expect(ready.consume(BET_EVENTS_QUEUE, () => Promise.resolve())).rejects.toThrow(
        'Only the Worker consumes messages',
      );
    });

    it('publishes to bet.events and checks the topology passively', async () => {
      expect(await attempt(as('api'), (channel) => verifyTopology(channel))).toBe('ok');
      expect(
        await attempt(as('api'), (channel) =>
          publish(channel, BET_EVENTS_EXCHANGE, ROUTING_KEYS.rollback),
        ),
      ).toBe('ok');
      const probe = await as('admin').createChannel();
      await probe.purgeQueue(BET_EVENTS_QUEUE);
      await probe.close();
    });

    it.each<[string, (channel: ConfirmChannel) => Promise<unknown>]>([
      ['consume bet.events.queue', (channel) => channel.consume(BET_EVENTS_QUEUE, () => undefined)],
      ['get from bet.events.queue', (channel) => channel.get(BET_EVENTS_QUEUE)],
      ['get from a DLQ', (channel) => channel.get(DEAD_LETTER_QUEUES.settled)],
      // Пассивная проверка ресурса без единого права — тоже отказ (поэтому verifyTopology
      // проверяет только bet.events).
      ['check bet.events.queue passively', (channel) => channel.checkQueue(BET_EVENTS_QUEUE)],
      ['check bet.retry passively', (channel) => channel.checkExchange(BET_RETRY_EXCHANGE)],
      ['declare a queue', (channel) => channel.assertQueue('')],
      ['declare bet.events', (channel) => channel.assertExchange(BET_EVENTS_EXCHANGE, 'topic')],
      [
        'publish to bet.dlx',
        (channel) => publish(channel, BET_DEAD_LETTER_EXCHANGE, 'failed.settled'),
      ],
      ['publish to bet.retry', (channel) => publish(channel, BET_RETRY_EXCHANGE, 'retry.300ms')],
      ['publish to the default exchange', (channel) => publish(channel, '', BET_EVENTS_QUEUE)],
    ])('is refused to %s', async (_, operation) => {
      expect(await attempt(as('api'), operation)).toBe('refused');
    });
  });

  describe('CLI', () => {
    it('checks the topology and its DLQs passively', async () => {
      expect(await attempt(as('cli'), (channel) => verifyTopology(channel))).toBe('ok');
      for (const queue of ALL_DEAD_LETTER_QUEUES) {
        expect(await attempt(as('cli'), (channel) => channel.checkQueue(queue))).toBe('ok');
      }
    });

    it('redrives a dead letter: reads the DLQ, publishes to bet.events and acks', async () => {
      const admin = await as('admin').createConfirmChannel();
      // Копии из проверок Worker-а — не часть этого сценария.
      for (const queue of [BET_EVENTS_QUEUE, ...ALL_DEAD_LETTER_QUEUES]) {
        await admin.purgeQueue(queue);
      }
      await publish(
        admin,
        BET_DEAD_LETTER_EXCHANGE,
        DEAD_LETTER_ROUTING_KEYS[ROUTING_KEYS.settled],
      );
      cli = service('cli', 'verify');
      cli.onModuleInit();
      await cli.waitForConnection(10_000);

      // Тот же путь, что у dlq:redrive (DeadLetterRedriveService): служебный канал с пассивной
      // проверкой топологии, basic.get без autoAck, публикация в bet.events, ack.
      const channel = await cli.openChannel(10_000);
      const message = await eventually(async () => {
        const got = await channel.get(DEAD_LETTER_QUEUES.settled, { noAck: false });
        if (!got) {
          throw new Error('The dead letter has not arrived yet');
        }
        return got;
      });
      await cli.publishEvent(ROUTING_KEYS.settled, message.content, { messageId: randomUUID() });
      channel.ack(message);
      await channel.close();

      await eventually(async () => {
        expect((await admin.checkQueue(DEAD_LETTER_QUEUES.settled)).messageCount).toBe(0);
        expect((await admin.checkQueue(BET_EVENTS_QUEUE)).messageCount).toBe(1);
      });
      await admin.purgeQueue(BET_EVENTS_QUEUE);
      await admin.close();
    });

    it.each<[string, (channel: ConfirmChannel) => Promise<unknown>]>([
      ['consume bet.events.queue', (channel) => channel.consume(BET_EVENTS_QUEUE, () => undefined)],
      ['get from bet.events.queue', (channel) => channel.get(BET_EVENTS_QUEUE)],
      ['declare a queue', (channel) => channel.assertQueue('')],
      [
        'publish to bet.dlx',
        (channel) => publish(channel, BET_DEAD_LETTER_EXCHANGE, 'failed.settled'),
      ],
      ['publish to bet.retry', (channel) => publish(channel, BET_RETRY_EXCHANGE, 'retry.300ms')],
      ['publish to the default exchange', (channel) => publish(channel, '', BET_EVENTS_QUEUE)],
    ])('is refused to %s', async (_, operation) => {
      expect(await attempt(as('cli'), operation)).toBe('refused');
    });
  });
});
