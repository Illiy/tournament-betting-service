import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { DynamicModule, ValueProvider } from '@nestjs/common';
import type { Channel } from 'amqplib';

import {
  ALL_DEAD_LETTER_QUEUES,
  BET_DEAD_LETTER_EXCHANGE,
  BET_EVENTS_EXCHANGE,
  BET_EVENTS_QUEUE,
  BET_RETRY_EXCHANGE,
  retryQueueName,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import { RabbitMQModule } from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.module';
import {
  assertTopology,
  RABBITMQ_TOPOLOGY_MODE,
  verifyTopology,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.topology';

const ROOT = join(__dirname, '..', '..', '..');

type Permission = 'configure' | 'write' | 'read';
type Account = 'api' | 'worker' | 'cli';

interface PermissionsFile {
  vhost: string;
  accounts: Record<string, Record<Permission, string> & { description: string }>;
}

const PERMISSIONS = JSON.parse(
  readFileSync(join(ROOT, 'infrastructure', 'rabbitmq', 'permissions.json'), 'utf8'),
) as PermissionsFile;

const PERMISSION_KINDS: readonly Permission[] = ['configure', 'write', 'read'];

/** Задержки retry по умолчанию (validation.schema.ts) и в тестах: имена retry-очередей разные. */
const RETRY_DELAY_SETS: readonly (readonly number[])[] = [
  [5_000, 30_000, 120_000],
  [300, 600, 900],
  [1_500, 3_600_000],
];

/**
 * Права, которых требует операция AMQP (таблица access control RabbitMQ). passive — ресурсы
 * пассивных проверок: RabbitMQ 4 разрешает их при любом из трёх прав на ресурс.
 */
type Required = Record<Permission | 'passive', Set<string>>;

const none = (): Required => ({
  configure: new Set(),
  write: new Set(),
  read: new Set(),
  passive: new Set(),
});

/**
 * Записывает права, которые брокер проверит на каждой операции канала. ack/nack, prefetch
 * и confirm.select прав не требуют.
 */
function recordingChannel(required: Required): Channel {
  const channel = {
    assertExchange: (exchange: string, _type: string, options?: { alternateExchange?: string }) => {
      required.configure.add(exchange);
      if (options?.alternateExchange) {
        required.write.add(options.alternateExchange);
        required.read.add(exchange);
      }
      return Promise.resolve({ exchange });
    },
    assertQueue: (queue: string, options?: { arguments?: Record<string, unknown> }) => {
      required.configure.add(queue);
      const deadLetterExchange = options?.arguments?.['x-dead-letter-exchange'];
      if (typeof deadLetterExchange === 'string') {
        // queue.declare с DLX: брокер проверяет право публиковать в DLX и читать очередь.
        required.write.add(deadLetterExchange);
        required.read.add(queue);
      }
      return Promise.resolve({ queue, messageCount: 0, consumerCount: 0 });
    },
    bindQueue: (queue: string, exchange: string) => {
      required.write.add(queue);
      required.read.add(exchange);
      return Promise.resolve({});
    },
    checkExchange: (exchange: string) => {
      required.passive.add(exchange);
      return Promise.resolve({});
    },
    checkQueue: (queue: string) => {
      required.passive.add(queue);
      return Promise.resolve({ queue, messageCount: 0, consumerCount: 0 });
    },
    publish: (exchange: string) => {
      required.write.add(exchange);
      return true;
    },
    consume: (queue: string) => {
      required.read.add(queue);
      return Promise.resolve({ consumerTag: 'tag' });
    },
    get: (queue: string) => {
      required.read.add(queue);
      return Promise.resolve(false);
    },
  };
  return channel as unknown as Channel;
}

/**
 * Что делает каждый процесс (§8, §29): API публикует события dev-tools (§29.2), Worker
 * объявляет топологию, потребляет bet.events.queue и публикует копии в bet.retry и bet.dlx,
 * CLI (dlq:redrive, publish:settled, publish:rollback, seed) читает DLQ и публикует в bet.events.
 */
async function requiredRights(account: Account): Promise<Required> {
  const required = none();
  const channel = recordingChannel(required);
  switch (account) {
    case 'api':
      await verifyTopology(channel);
      channel.publish(BET_EVENTS_EXCHANGE, 'bet.settled', Buffer.from('{}'));
      break;
    case 'worker':
      for (const delays of RETRY_DELAY_SETS) {
        await assertTopology(channel, delays);
      }
      await channel.consume(BET_EVENTS_QUEUE, () => undefined);
      channel.publish(BET_RETRY_EXCHANGE, 'retry.5s', Buffer.from('{}'));
      channel.publish(BET_DEAD_LETTER_EXCHANGE, 'failed.settled', Buffer.from('{}'));
      break;
    case 'cli':
      await verifyTopology(channel);
      for (const queue of ALL_DEAD_LETTER_QUEUES) {
        await channel.get(queue, { noAck: false });
      }
      channel.publish(BET_EVENTS_EXCHANGE, 'bet.settled', Buffer.from('{}'));
      break;
  }
  return required;
}

/** Все ресурсы топологии и чужие имена, похожие на них: права проверяются на всём наборе. */
function resourceUniverse(): string[] {
  const topology = [
    BET_EVENTS_EXCHANGE,
    BET_RETRY_EXCHANGE,
    BET_DEAD_LETTER_EXCHANGE,
    BET_EVENTS_QUEUE,
    ...ALL_DEAD_LETTER_QUEUES,
    ...RETRY_DELAY_SETS.flat().map(retryQueueName),
  ];
  const foreign = [
    // Default exchange ('' в AMQP) в правах называется amq.default.
    'amq.default',
    'amq.topic',
    'amq.direct',
    'amq.gen-JzTY20BRgKO-HjmUJj0wLg',
    'bet.events2',
    'xbet.events',
    'bet.events.',
    'bet_events',
    'bet.events.queue2',
    'bet.events.queue.copy',
    'bet.retry2',
    'bet.retry.queue',
    'bet.retry.5h.queue',
    'bet.retry.5s.queue.copy',
    'bet.retry.s.queue',
    'bet.dlx2',
    'bet.settled.dlq2',
    'bet.other.dlq',
    'bet.settled',
    'bet.rollback',
    'other.queue',
  ];
  return [...new Set([...topology, ...foreign])];
}

function grantedNames(account: Account, permission: Permission, universe: string[]): string[] {
  const rights = PERMISSIONS.accounts[account];
  if (!rights) {
    throw new Error(`permissions.json has no ${account} user`);
  }
  const pattern = new RegExp(rights[permission]);
  return universe.filter((name) => pattern.test(name)).sort();
}

describe('RabbitMQ users and permissions (§31.4)', () => {
  it('describes exactly the API, Worker and CLI users on the vhost "/"', () => {
    expect(PERMISSIONS.vhost).toBe('/');
    expect(Object.keys(PERMISSIONS.accounts).sort()).toEqual(['api', 'cli', 'worker']);
  });

  it('anchors every permission: RabbitMQ matches a pattern anywhere in the name', () => {
    for (const account of Object.values(PERMISSIONS.accounts)) {
      for (const permission of PERMISSION_KINDS) {
        expect(account[permission]).toMatch(/^\^.*\$$/);
      }
    }
  });

  // Ровно то, что нужно процессу: и лишнее право, и недостающее роняют тест.
  it.each<[Account, Permission]>(
    (['api', 'worker', 'cli'] as const).flatMap((account) =>
      PERMISSION_KINDS.map((permission): [Account, Permission] => [account, permission]),
    ),
  )('grants %s exactly the %s rights its operations need', async (account, permission) => {
    const universe = resourceUniverse();
    const required = [...(await requiredRights(account))[permission]].sort();

    expect(required.every((name) => universe.includes(name))).toBe(true);
    expect(grantedNames(account, permission, universe)).toEqual(required);
  });

  // Иначе брокер отвечает на пассивную проверку 403 ACCESS_REFUSED (rabbitmq:4.3.8).
  it.each<Account>(['api', 'worker', 'cli'])(
    'lets %s check passively only resources it has a permission on',
    async (account) => {
      const universe = resourceUniverse();
      const passive = [...(await requiredRights(account)).passive];

      for (const name of passive) {
        expect(
          PERMISSION_KINDS.some((permission) =>
            grantedNames(account, permission, universe).includes(name),
          ),
        ).toBe(true);
      }
    },
  );

  it('keeps the API a pure producer: publish to bet.events, nothing to consume or declare', async () => {
    const api = await requiredRights('api');

    expect([...api.write]).toEqual([BET_EVENTS_EXCHANGE]);
    expect(api.read.size + api.configure.size).toBe(0);
  });

  it('lets only the CLI read the DLQs and only the Worker consume bet.events.queue', () => {
    const universe = resourceUniverse();

    expect(grantedNames('cli', 'read', universe)).toEqual([...ALL_DEAD_LETTER_QUEUES].sort());
    expect(grantedNames('worker', 'read', universe)).toContain(BET_EVENTS_QUEUE);
    for (const queue of ALL_DEAD_LETTER_QUEUES) {
      expect(grantedNames('worker', 'read', universe)).not.toContain(queue);
    }
  });
});

describe('Who declares the topology', () => {
  const modeOf = (module: DynamicModule): unknown =>
    (module.providers ?? []).find(
      (provider): provider is ValueProvider =>
        typeof provider === 'object' &&
        'provide' in provider &&
        provider.provide === RABBITMQ_TOPOLOGY_MODE,
    )?.useValue;

  it('declares it only in the Worker; the API and the CLI verify it passively', () => {
    expect(modeOf(RabbitMQModule.forWorker())).toBe('declare');
    expect(modeOf(RabbitMQModule.forApi())).toBe('verify');
    expect(modeOf(RabbitMQModule.forCli())).toBe('verify');
  });

  it('verifies when the module is imported as is', () => {
    const providers = Reflect.getMetadata('providers', RabbitMQModule) as unknown[];

    expect(modeOf({ module: RabbitMQModule, providers: providers as ValueProvider[] })).toBe(
      'verify',
    );
  });

  // Режим — параметр модуля процесса, а не конфигурация (§31.4).
  it.each<[string, string]>([
    ['apps/api/src/app.module.ts', 'forApi'],
    ['apps/worker/src/worker.module.ts', 'forWorker'],
    ['scripts/redrive-dlq.ts', 'forCli'],
    ['scripts/publish-settled.ts', 'forCli'],
    ['scripts/publish-rollback.ts', 'forCli'],
    ['scripts/seed.ts', 'forCli'],
  ])('%s imports RabbitMQModule.%s()', (file, mode) => {
    const source = readFileSync(join(ROOT, file), 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('import '))
      .join('\n');
    const uses = [...source.matchAll(/\bRabbitMQModule\b(\.\w+\(\))?/g)].map((match) => match[0]);

    expect(uses).toEqual([`RabbitMQModule.${mode}()`]);
  });
});
