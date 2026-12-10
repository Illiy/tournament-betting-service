import type { Channel } from 'amqplib';

import {
  BET_DEAD_LETTER_EXCHANGE,
  BET_EVENTS_EXCHANGE,
  BET_EVENTS_QUEUE,
  BET_RETRY_EXCHANGE,
  DEAD_LETTER_QUEUES,
  DEAD_LETTER_ROUTING_KEYS,
  ROUTING_KEYS,
  retryQueueName,
  retryRoutingKey,
} from './rabbitmq.constants';

/**
 * Объявляет exchanges, очереди и привязки (§29.1). Операции идемпотентны и выполняются
 * при каждом (пере)подключении канала: после рестарта брокера топология восстанавливается.
 *
 * @param retryDelaysMs задержки ограниченного retry из конфигурации: на каждую — своя очередь с TTL.
 */
export async function assertTopology(
  channel: Channel,
  retryDelaysMs: readonly number[],
): Promise<void> {
  await channel.assertExchange(BET_EVENTS_EXCHANGE, 'topic', { durable: true });
  await channel.assertExchange(BET_RETRY_EXCHANGE, 'direct', { durable: true });
  await channel.assertExchange(BET_DEAD_LETTER_EXCHANGE, 'direct', { durable: true });

  // Одна очередь обоих типов: события одной ставки сохраняют общий порядок (§8.1, §27.5).
  // Single active consumer: даже при нескольких процессах Worker сообщения получает один consumer.
  // DLX без фиксированного routing key: при reject без requeue сообщение уходит в bet.dlx
  // со своим исходным ключом (bet.settled / bet.rollback) — это fallback, если явная
  // публикация в DLQ не удалась.
  await channel.assertQueue(BET_EVENTS_QUEUE, {
    durable: true,
    arguments: {
      'x-queue-type': 'classic',
      'x-single-active-consumer': true,
      'x-dead-letter-exchange': BET_DEAD_LETTER_EXCHANGE,
    },
  });
  await channel.bindQueue(BET_EVENTS_QUEUE, BET_EVENTS_EXCHANGE, ROUTING_KEYS.settled);
  await channel.bindQueue(BET_EVENTS_QUEUE, BET_EVENTS_EXCHANGE, ROUTING_KEYS.rollback);

  // Очереди отложенного повтора: без consumers. По истечении TTL брокер возвращает сообщение
  // в bet.events со всеми исходными routing keys, включая заголовок CC с ключом типа события.
  for (const delayMs of new Set(retryDelaysMs)) {
    const queue = retryQueueName(delayMs);
    await channel.assertQueue(queue, {
      durable: true,
      arguments: {
        'x-queue-type': 'classic',
        'x-message-ttl': delayMs,
        'x-dead-letter-exchange': BET_EVENTS_EXCHANGE,
      },
    });
    await channel.bindQueue(queue, BET_RETRY_EXCHANGE, retryRoutingKey(delayMs));
  }

  // DLQ по типу события: явная публикация (failed.<тип>) и fallback через DLX основной очереди.
  for (const [queue, keys] of [
    [
      DEAD_LETTER_QUEUES.settled,
      [DEAD_LETTER_ROUTING_KEYS[ROUTING_KEYS.settled], ROUTING_KEYS.settled],
    ],
    [
      DEAD_LETTER_QUEUES.rollback,
      [DEAD_LETTER_ROUTING_KEYS[ROUTING_KEYS.rollback], ROUTING_KEYS.rollback],
    ],
  ] as const) {
    await channel.assertQueue(queue, {
      durable: true,
      arguments: { 'x-queue-type': 'classic' },
    });
    for (const key of keys) {
      await channel.bindQueue(queue, BET_DEAD_LETTER_EXCHANGE, key);
    }
  }
}

/**
 * Кто объявляет топологию (§31.4, принцип наименьших привилегий):
 * - declare — Worker: объявляет exchanges, очереди и привязки (у его пользователя RabbitMQ есть
 *   право configure на свою топологию);
 * - verify — API и CLI: только проверяют её пассивно. Права configure у их пользователей нет:
 *   объявление закончилось бы ACCESS_REFUSED.
 */
export type TopologyMode = 'declare' | 'verify';

/** Токен режима топологии процесса: задают RabbitMQModule.forWorker() / forApi() / forCli(). */
export const RABBITMQ_TOPOLOGY_MODE = Symbol('RABBITMQ_TOPOLOGY_MODE');

/** Топологии ещё нет (её объявляет Worker) или она неполна. */
export class TopologyNotDeclaredError extends Error {
  constructor(readonly reason: string) {
    super(`RabbitMQ topology is not declared yet (${reason}); the Worker declares it on start`);
    this.name = 'TopologyNotDeclaredError';
  }
}

/**
 * Exchange, наличие которого проверяют процессы в режиме verify: в него публикуют и API, и CLI.
 *
 * Пассивное объявление (passive=true) RabbitMQ 4 разрешает, только если у пользователя есть
 * хотя бы одно право (configure, write или read) на ресурс; иначе — 403 ACCESS_REFUSED
 * (проверено на rabbitmq:4.3.8). Общее право API и CLI — write на bet.events, поэтому
 * проверяется только он. Очереди и привязки объявляет Worker сразу после exchanges; публикация
 * с mandatory сообщает о неготовой очереди (UnroutableMessageError), а basic.get из DLQ у
 * dlq:redrive — 404 NOT_FOUND с именем очереди.
 */
export const VERIFIED_EXCHANGES: readonly string[] = [BET_EVENTS_EXCHANGE];

/**
 * Пассивная проверка топологии (режим verify): exchange bet.events существует, то есть
 * Worker объявил топологию.
 *
 * Отсутствующий ресурс брокер сообщает ошибкой канала 404 NOT_FOUND и закрывает канал,
 * поэтому проверка выполняется на отдельном временном канале, а не на канале публикации.
 */
export async function verifyTopology(channel: Channel): Promise<void> {
  try {
    for (const exchange of VERIFIED_EXCHANGES) {
      await channel.checkExchange(exchange);
    }
  } catch (error) {
    // Остальные ошибки (нет прав, канал или соединение закрыты, таймаут) — не про топологию.
    if (isNotFound(error)) {
      throw new TopologyNotDeclaredError(notFoundReason(error));
    }
    throw error;
  }
}

/** Ответ брокера 404 NOT_FOUND: amqplib кладёт reply code в поле code ошибки. */
function isNotFound(error: unknown): error is Error {
  return error instanceof Error && (error as Error & { code?: unknown }).code === 404;
}

/** Причина из ответа брокера: `NOT_FOUND - no exchange 'bet.events' in vhost '/'`. */
function notFoundReason(error: Error): string {
  return /"([^"]+)"/.exec(error.message)?.[1] ?? error.message;
}
