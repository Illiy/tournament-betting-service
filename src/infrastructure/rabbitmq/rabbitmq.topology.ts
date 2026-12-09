import type { Channel } from 'amqplib';

import {
  BET_EVENTS_DEAD_LETTER_EXCHANGE,
  BET_EVENTS_DEAD_LETTER_QUEUE,
  BET_EVENTS_EXCHANGE,
  BET_EVENTS_RETRY_EXCHANGE,
  QUEUES,
  ROUTING_KEYS,
} from './rabbitmq.constants';

/**
 * Объявляет exchange, очереди и привязки. Операции идемпотентны и выполняются
 * при каждом (пере)подключении канала: после рестарта брокера топология восстанавливается.
 */
export async function assertTopology(channel: Channel): Promise<void> {
  await channel.assertExchange(BET_EVENTS_EXCHANGE, 'topic', { durable: true });
  await channel.assertExchange(BET_EVENTS_RETRY_EXCHANGE, 'direct', { durable: true });
  await channel.assertExchange(BET_EVENTS_DEAD_LETTER_EXCHANGE, 'fanout', { durable: true });

  // Основные очереди: отклонённые сообщения уходят в DLX.
  for (const [queue, routingKey] of [
    [QUEUES.settled, ROUTING_KEYS.settled],
    [QUEUES.rollback, ROUTING_KEYS.rollback],
  ] as const) {
    await channel.assertQueue(queue, {
      durable: true,
      arguments: {
        'x-queue-type': 'classic',
        'x-dead-letter-exchange': BET_EVENTS_DEAD_LETTER_EXCHANGE,
      },
    });
    await channel.bindQueue(queue, BET_EVENTS_EXCHANGE, routingKey);
  }

  // Очереди отложенного повтора: без consumers; по истечении TTL сообщения
  // возвращаются в bet.events с исходным routing key.
  for (const [queue, routingKey] of [
    [QUEUES.settledRetry, ROUTING_KEYS.settled],
    [QUEUES.rollbackRetry, ROUTING_KEYS.rollback],
  ] as const) {
    await channel.assertQueue(queue, {
      durable: true,
      arguments: {
        'x-queue-type': 'classic',
        'x-dead-letter-exchange': BET_EVENTS_EXCHANGE,
      },
    });
    await channel.bindQueue(queue, BET_EVENTS_RETRY_EXCHANGE, routingKey);
  }

  await channel.assertQueue(BET_EVENTS_DEAD_LETTER_QUEUE, {
    durable: true,
    arguments: { 'x-queue-type': 'classic' },
  });
  await channel.bindQueue(BET_EVENTS_DEAD_LETTER_QUEUE, BET_EVENTS_DEAD_LETTER_EXCHANGE, '');
}
