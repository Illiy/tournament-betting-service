import type { Channel } from 'amqplib';

import {
  BET_DEAD_LETTER_EXCHANGE,
  BET_EVENTS_EXCHANGE,
  BET_EVENTS_QUEUE,
  BET_RETRY_EXCHANGE,
  DEAD_LETTER_QUEUE_BY_EVENT,
  DEAD_LETTER_QUEUES,
  DEAD_LETTER_ROUTING_KEYS,
  EVENT_BY_DEAD_LETTER_QUEUE,
  isEventRoutingKey,
  retryLabel,
  retryQueueName,
  retryQueueNames,
  retryRoutingKey,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import { assertTopology } from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.topology';

/** Канал, который записывает объявления топологии по порядку. */
function recordingChannel(): { channel: Channel; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    (...args: unknown[]): Promise<object> => {
      calls.push([name, ...args]);
      return Promise.resolve({});
    };
  const channel = {
    assertExchange: record('assertExchange'),
    assertQueue: record('assertQueue'),
    bindQueue: record('bindQueue'),
  } as unknown as Channel;
  return { channel, calls };
}

/** Брокер в миниатюре: куда попадёт сообщение по объявленным привязкам (direct и topic без масок). */
function routes(calls: unknown[][], exchange: string, routingKey: string): string[] {
  return calls
    .filter(
      ([name, , boundExchange, key]) =>
        name === 'bindQueue' && boundExchange === exchange && key === routingKey,
    )
    .map(([, queue]) => queue as string);
}

/** §8.1, §29.1: топология событий ставки. */
describe('assertTopology', () => {
  it('declares exactly the exchanges, queues and bindings of the topology', async () => {
    const { channel, calls } = recordingChannel();

    await assertTopology(channel, [5_000, 30_000, 120_000]);

    expect(calls).toEqual([
      ['assertExchange', BET_EVENTS_EXCHANGE, 'topic', { durable: true }],
      ['assertExchange', BET_RETRY_EXCHANGE, 'direct', { durable: true }],
      ['assertExchange', BET_DEAD_LETTER_EXCHANGE, 'direct', { durable: true }],
      [
        'assertQueue',
        BET_EVENTS_QUEUE,
        {
          durable: true,
          arguments: {
            'x-queue-type': 'classic',
            'x-single-active-consumer': true,
            'x-dead-letter-exchange': BET_DEAD_LETTER_EXCHANGE,
          },
        },
      ],
      ['bindQueue', BET_EVENTS_QUEUE, BET_EVENTS_EXCHANGE, 'bet.settled'],
      ['bindQueue', BET_EVENTS_QUEUE, BET_EVENTS_EXCHANGE, 'bet.rollback'],
      [
        'assertQueue',
        'bet.retry.5s.queue',
        {
          durable: true,
          arguments: {
            'x-queue-type': 'classic',
            'x-message-ttl': 5_000,
            'x-dead-letter-exchange': BET_EVENTS_EXCHANGE,
          },
        },
      ],
      ['bindQueue', 'bet.retry.5s.queue', BET_RETRY_EXCHANGE, 'retry.5s'],
      [
        'assertQueue',
        'bet.retry.30s.queue',
        {
          durable: true,
          arguments: {
            'x-queue-type': 'classic',
            'x-message-ttl': 30_000,
            'x-dead-letter-exchange': BET_EVENTS_EXCHANGE,
          },
        },
      ],
      ['bindQueue', 'bet.retry.30s.queue', BET_RETRY_EXCHANGE, 'retry.30s'],
      [
        'assertQueue',
        'bet.retry.2m.queue',
        {
          durable: true,
          arguments: {
            'x-queue-type': 'classic',
            'x-message-ttl': 120_000,
            'x-dead-letter-exchange': BET_EVENTS_EXCHANGE,
          },
        },
      ],
      ['bindQueue', 'bet.retry.2m.queue', BET_RETRY_EXCHANGE, 'retry.2m'],
      [
        'assertQueue',
        'bet.settled.dlq',
        { durable: true, arguments: { 'x-queue-type': 'classic' } },
      ],
      ['bindQueue', 'bet.settled.dlq', BET_DEAD_LETTER_EXCHANGE, 'failed.settled'],
      ['bindQueue', 'bet.settled.dlq', BET_DEAD_LETTER_EXCHANGE, 'bet.settled'],
      [
        'assertQueue',
        'bet.rollback.dlq',
        { durable: true, arguments: { 'x-queue-type': 'classic' } },
      ],
      ['bindQueue', 'bet.rollback.dlq', BET_DEAD_LETTER_EXCHANGE, 'failed.rollback'],
      ['bindQueue', 'bet.rollback.dlq', BET_DEAD_LETTER_EXCHANGE, 'bet.rollback'],
    ]);
  });

  // Ключ DLX не фиксирован: reject без requeue уводит сообщение в DLQ своего типа (fallback).
  it('gives the main queue a dead-letter exchange without a fixed routing key', async () => {
    const { channel, calls } = recordingChannel();
    await assertTopology(channel, [300]);

    const [, , options] = calls.find(
      ([name, queue]) => name === 'assertQueue' && queue === BET_EVENTS_QUEUE,
    ) as [string, string, { arguments: Record<string, unknown> }];
    expect(options.arguments).not.toHaveProperty('x-dead-letter-routing-key');
    expect(routes(calls, BET_DEAD_LETTER_EXCHANGE, 'bet.settled')).toEqual(['bet.settled.dlq']);
    expect(routes(calls, BET_DEAD_LETTER_EXCHANGE, 'bet.rollback')).toEqual(['bet.rollback.dlq']);
  });

  it('routes both event types to the one ordered queue', async () => {
    const { channel, calls } = recordingChannel();
    await assertTopology(channel, [300]);

    expect(routes(calls, BET_EVENTS_EXCHANGE, 'bet.settled')).toEqual([BET_EVENTS_QUEUE]);
    expect(routes(calls, BET_EVENTS_EXCHANGE, 'bet.rollback')).toEqual([BET_EVENTS_QUEUE]);
    // Ключ retry-копии не ведёт в очередь событий: обратно её приводит только ключ из CC.
    expect(routes(calls, BET_EVENTS_EXCHANGE, 'retry.300ms')).toEqual([]);
  });

  it('declares one retry queue per distinct delay, each with its own TTL', async () => {
    const { channel, calls } = recordingChannel();
    await assertTopology(channel, [300, 600, 600, 900]);

    const retryQueues = calls
      .filter(([name, queue]) => name === 'assertQueue' && String(queue).startsWith('bet.retry.'))
      .map(([, queue, options]) => [
        queue,
        (options as { arguments: Record<string, unknown> }).arguments['x-message-ttl'],
      ]);
    expect(retryQueues).toEqual([
      ['bet.retry.300ms.queue', 300],
      ['bet.retry.600ms.queue', 600],
      ['bet.retry.900ms.queue', 900],
    ]);
    expect(routes(calls, BET_RETRY_EXCHANGE, 'retry.600ms')).toEqual(['bet.retry.600ms.queue']);
  });

  it('stops at the first declaration the broker refuses', async () => {
    const { channel, calls } = recordingChannel();
    (channel as unknown as { assertQueue: unknown }).assertQueue = () =>
      Promise.reject(new Error('PRECONDITION_FAILED - inequivalent arg'));

    await expect(assertTopology(channel, [300])).rejects.toThrow('PRECONDITION_FAILED');
    expect(calls.filter(([name]) => name === 'bindQueue')).toEqual([]);
  });
});

describe('retry naming', () => {
  it.each([
    [300, '300ms'],
    [1_500, '1500ms'],
    [1_000, '1s'],
    [5_000, '5s'],
    [30_000, '30s'],
    [90_000, '90s'],
    [60_000, '1m'],
    [120_000, '2m'],
    [3_600_000, '60m'],
  ])('labels a delay of %p ms as %s', (delayMs, label) => {
    expect(retryLabel(delayMs)).toBe(label);
    expect(retryQueueName(delayMs)).toBe(`bet.retry.${label}.queue`);
    expect(retryRoutingKey(delayMs)).toBe(`retry.${label}`);
  });

  it.each([0, -300, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses a delay of %p',
    (delayMs) => {
      expect(() => retryLabel(delayMs)).toThrow('Retry delay must be a positive integer');
    },
  );

  it('lists each retry queue once', () => {
    expect(retryQueueNames([5_000, 5_000, 30_000])).toEqual([
      'bet.retry.5s.queue',
      'bet.retry.30s.queue',
    ]);
  });
});

describe('dead-letter naming', () => {
  it('maps each event type to its own DLQ and back', () => {
    expect(DEAD_LETTER_QUEUE_BY_EVENT).toEqual({
      'bet.settled': DEAD_LETTER_QUEUES.settled,
      'bet.rollback': DEAD_LETTER_QUEUES.rollback,
    });
    expect(DEAD_LETTER_ROUTING_KEYS).toEqual({
      'bet.settled': 'failed.settled',
      'bet.rollback': 'failed.rollback',
    });
    expect(EVENT_BY_DEAD_LETTER_QUEUE).toEqual({
      'bet.settled.dlq': 'bet.settled',
      'bet.rollback.dlq': 'bet.rollback',
    });
  });

  it.each([
    ['bet.settled', true],
    ['bet.rollback', true],
    ['retry.5s', false],
    [BET_EVENTS_QUEUE, false],
    ['bet.cancelled', false],
    [undefined, false],
  ])('treats %p as an event routing key: %p', (value, expected) => {
    expect(isEventRoutingKey(value)).toBe(expected);
  });
});
