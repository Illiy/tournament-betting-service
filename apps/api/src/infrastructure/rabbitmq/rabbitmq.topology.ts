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
