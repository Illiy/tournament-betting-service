import { EventEmitter } from 'node:events';

import type { ConsumeMessage } from 'amqplib';
import type { PinoLogger } from 'nestjs-pino';

import { MetricsService } from '../../../src/infrastructure/metrics/metrics.service';
import {
  BET_EVENTS_EXCHANGE,
  BET_EVENTS_RETRY_EXCHANGE,
  HEADERS,
  QUEUES,
} from '../../../src/infrastructure/rabbitmq/rabbitmq.constants';
import {
  type MessageControls,
  RabbitMQService,
  UnroutableMessageError,
} from '../../../src/infrastructure/rabbitmq/rabbitmq.service';
import { metricValue } from '../../support/metrics';
import { unitConfig } from '../../support/unit';

type Setup = (channel: FakeChannel) => Promise<void>;
type ConsumeCallback = (message: ConsumeMessage | null) => void;

/** Канал amqplib: подписки, подтверждения и объявление топологии. */
class FakeChannel extends EventEmitter {
  private nextTag = 0;
  readonly subscriptions = new Map<string, { queue: string; callback: ConsumeCallback }>();
  readonly assertExchange = jest.fn().mockResolvedValue({});
  readonly assertQueue = jest.fn().mockResolvedValue({});
  readonly bindQueue = jest.fn().mockResolvedValue({});
  readonly prefetch = jest.fn().mockResolvedValue(undefined);
  readonly ack = jest.fn();
  readonly nack = jest.fn();
  /** Ошибка следующих подписок (очередь ещё не создана и т.п.). */
  consumeError?: Error;

  readonly consume = jest.fn((queue: string, callback: ConsumeCallback) => {
    if (this.consumeError) {
      return Promise.reject(this.consumeError);
    }
    this.nextTag += 1;
    const consumerTag = `ctag-${this.nextTag}`;
    this.subscriptions.set(consumerTag, { queue, callback });
    return Promise.resolve({ consumerTag });
  });

  readonly cancel = jest.fn((consumerTag: string) => {
    this.subscriptions.delete(consumerTag);
    return Promise.resolve({ consumerTag });
  });

  subscribedTo(queue: string): boolean {
    return [...this.subscriptions.values()].some((subscription) => subscription.queue === queue);
  }

  deliver(queue: string, message: ConsumeMessage): void {
    const subscription = [...this.subscriptions.values()].find((s) => s.queue === queue);
    if (!subscription) {
      throw new Error(`No subscription to ${queue}`);
    }
    subscription.callback(message);
  }

  /** basic.cancel от брокера: очередь удалена. amqplib передаёт consumer'у null. */
  cancelByBroker(queue: string): void {
    for (const [tag, subscription] of this.subscriptions) {
      if (subscription.queue === queue) {
        this.subscriptions.delete(tag);
        subscription.callback(null);
      }
    }
  }
}

/** ChannelWrapper amqp-connection-manager поверх одного FakeChannel. */
class FakeWrapper extends EventEmitter {
  readonly channel = new FakeChannel();
  private readonly setups: Setup[] = [];
  /** Routing key, для которых брокер вернёт публикацию (нет привязанной очереди). */
  unroutable = new Set<string>();
  publishError?: Error;

  readonly publish = jest.fn(
    (exchange: string, routingKey: string, content: Buffer, options: { headers?: object }) => {
      if (this.publishError) {
        return Promise.reject(this.publishError);
      }
      if (this.unroutable.has(routingKey)) {
        // basic.return приходит раньше подтверждения публикации.
        this.channel.emit('return', {
          content,
          fields: { exchange, routingKey, replyCode: 312, replyText: 'NO_ROUTE' },
          properties: { headers: options.headers },
        });
      }
      return Promise.resolve();
    },
  );

  constructor(setup?: Setup) {
    super();
    if (setup) {
      this.setups.push(setup);
      void setup(this.channel);
    }
  }

  async addSetup(setup: Setup): Promise<void> {
    this.setups.push(setup);
    await setup(this.channel);
  }

  removeSetup(setup: Setup): Promise<void> {
    this.setups.splice(this.setups.indexOf(setup), 1);
    return Promise.resolve();
  }

  waitForConnect(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

class FakeConnection extends EventEmitter {
  readonly wrappers: FakeWrapper[] = [];

  createChannel(options: { setup?: Setup }): FakeWrapper {
    const wrapper = new FakeWrapper(options.setup);
    this.wrappers.push(wrapper);
    return wrapper;
  }

  isConnected(): boolean {
    return true;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

let connection: FakeConnection;

jest.mock('amqp-connection-manager', () => ({
  __esModule: true,
  default: { connect: () => connection },
}));

function message(headers: Record<string, unknown> = {}, tag = 1): ConsumeMessage {
  return {
    content: Buffer.from('{}'),
    fields: {
      deliveryTag: tag,
      redelivered: false,
      exchange: BET_EVENTS_EXCHANGE,
      routingKey: 'bet.settled',
      consumerTag: 'ctag-1',
    },
    properties: {
      headers,
      messageId: 'message-1',
      correlationId: 'chain-1',
      contentType: 'application/json',
      timestamp: 1_796_896_801,
    },
  } as unknown as ConsumeMessage;
}

/**
 * Поведение клиента RabbitMQ на фейковом соединении: публикация с mandatory (DEC-038),
 * однократное подтверждение, отмена подписки брокером (DEC-039), пауза (DEC-037).
 */
describe('RabbitMQService', () => {
  let metrics: MetricsService;
  let logger: Record<'info' | 'warn' | 'error' | 'debug', jest.Mock>;
  let service: RabbitMQService;

  beforeEach(() => {
    connection = new FakeConnection();
    metrics = new MetricsService();
    logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    service = new RabbitMQService(unitConfig(), logger as unknown as PinoLogger, metrics);
    service.onModuleInit();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const publisher = (): FakeWrapper => connection.wrappers[0] as FakeWrapper;
  const consumerChannel = (index = 0): FakeChannel =>
    (connection.wrappers[index + 1] as FakeWrapper).channel;

  async function metric(name: string, labels: Record<string, string>): Promise<number | undefined> {
    return metricValue(await metrics.render(), name, labels);
  }

  function logged(mock: jest.Mock, text: string): unknown[] {
    return (mock.mock.calls as [unknown, unknown][])
      .filter(([, message]) => message === text)
      .map(([fields]) => fields);
  }

  describe('publishing', () => {
    it('publishes persistent mandatory messages with a fresh publish ID', async () => {
      await service.publishEvent('bet.settled', Buffer.from('{}'), { messageId: 'm-1' });
      await service.publishEvent('bet.settled', Buffer.from('{}'), { messageId: 'm-2' });

      const calls = publisher().publish.mock.calls;
      expect(calls.map(([exchange, routingKey]) => [exchange, routingKey])).toEqual([
        [BET_EVENTS_EXCHANGE, 'bet.settled'],
        [BET_EVENTS_EXCHANGE, 'bet.settled'],
      ]);
      const [first, second] = calls.map(
        ([, , , options]) => options as { headers: Record<string, unknown> },
      );
      expect(first).toMatchObject({ mandatory: true, persistent: true, messageId: 'm-1' });
      expect(first?.headers[HEADERS.publishId]).toEqual(expect.any(String));
      expect(first?.headers[HEADERS.publishId]).not.toBe(second?.headers[HEADERS.publishId]);
    });

    // DEC-038: без mandatory брокер молча отбросил бы такое сообщение.
    it('fails a publication the broker could not route', async () => {
      publisher().unroutable.add('bet.unknown');

      await expect(
        service.publishEvent('bet.unknown', Buffer.from('{}'), {}),
      ).rejects.toBeInstanceOf(UnroutableMessageError);
      expect(await metric('rabbitmq_errors_total', { kind: 'publish_unroutable' })).toBe(1);
      expect(
        logged(logger.warn, 'Message returned by the broker: no queue is bound to the routing key'),
      ).toEqual([{ exchange: BET_EVENTS_EXCHANGE, routingKey: 'bet.unknown', replyCode: 312 }]);

      // Другие публикации не считаются возвращёнными.
      await expect(
        service.publishEvent('bet.settled', Buffer.from('{}'), {}),
      ).resolves.toBeUndefined();
    });

    it('counts a publication the broker did not confirm', async () => {
      publisher().publishError = new Error('Message was nacked');

      await expect(service.publishEvent('bet.settled', Buffer.from('{}'), {})).rejects.toThrow(
        'Message was nacked',
      );
      expect(await metric('rabbitmq_errors_total', { kind: 'publish_failed' })).toBe(1);
    });

    it('publishes the retry copy with the given routing key and without broker headers', async () => {
      const original = message({
        [HEADERS.traceparent]: 'trace',
        [HEADERS.retryAttempt]: 1,
        [HEADERS.publishId]: 'old-publish',
        'x-death': [{ queue: QUEUES.settledRetry, reason: 'expired' }],
        'x-first-death-queue': QUEUES.settledRetry,
        'x-last-death-queue': QUEUES.settledRetry,
      });

      await service.publishRetry(original, {
        routingKey: 'bet.settled',
        attempt: 2,
        delayMs: 500,
        errorCode: 'BET_NOT_FOUND',
      });

      const [exchange, routingKey, content, options] = publisher().publish.mock.calls[0] as [
        string,
        string,
        Buffer,
        { headers: Record<string, unknown>; expiration: string; messageId: string },
      ];
      expect([exchange, routingKey, content]).toEqual([
        BET_EVENTS_RETRY_EXCHANGE,
        'bet.settled',
        original.content,
      ]);
      expect(options).toMatchObject({
        expiration: '500',
        messageId: 'message-1',
        correlationId: 'chain-1',
        timestamp: 1_796_896_801,
      });
      expect(options.headers).toEqual({
        [HEADERS.traceparent]: 'trace',
        [HEADERS.retryAttempt]: 2,
        [HEADERS.lastErrorCode]: 'BET_NOT_FOUND',
        [HEADERS.publishId]: expect.not.stringMatching(/^old-publish$/),
      });
    });
  });

  describe('consuming', () => {
    let controls: MessageControls | undefined;
    let handler: jest.Mock<Promise<void>, [ConsumeMessage, MessageControls]>;

    beforeEach(async () => {
      controls = undefined;
      handler = jest.fn((_message: ConsumeMessage, received: MessageControls) => {
        controls = received;
        received.ack();
        return Promise.resolve();
      });
      await service.consume(QUEUES.settled, handler);
    });

    async function settle(): Promise<void> {
      await new Promise((resolve) => setImmediate(resolve));
    }

    it('subscribes with manual acknowledgements and the configured prefetch', () => {
      const channel = consumerChannel();
      expect(channel.prefetch).toHaveBeenCalledWith(10);
      expect(channel.consume).toHaveBeenCalledWith(QUEUES.settled, expect.any(Function), {
        noAck: false,
      });
      expect(service.isConsuming()).toBe(true);
      expect(service.consumerState()).toBe('active');
    });

    // Повторный ack того же delivery tag брокер считает ошибкой и закрывает канал.
    it('settles each message exactly once', async () => {
      const channel = consumerChannel();
      channel.deliver(QUEUES.settled, message());
      await settle();

      controls?.ack();
      controls?.reject();
      controls?.requeue();

      expect(channel.ack).toHaveBeenCalledTimes(1);
      expect(channel.nack).not.toHaveBeenCalled();
    });

    it('sends a message to the DLQ when the handler throws, instead of requeueing it forever', async () => {
      handler.mockRejectedValue(new TypeError('handler bug'));
      const channel = consumerChannel();
      const delivered = message();

      channel.deliver(QUEUES.settled, delivered);
      await settle();

      expect(channel.nack).toHaveBeenCalledWith(delivered, false, false);
      expect(await metric('app_unhandled_errors_total', { source: 'consumer' })).toBe(1);
      expect(logged(logger.error, 'Unhandled consumer error, message sent to DLQ')).toEqual([
        expect.objectContaining({ queue: QUEUES.settled, errorMessage: 'handler bug' }),
      ]);
    });

    it('sends a message to the DLQ when the handler finishes without settling it', async () => {
      handler.mockResolvedValue(undefined);
      const channel = consumerChannel();
      const delivered = message();

      channel.deliver(QUEUES.settled, delivered);
      await settle();

      expect(channel.nack).toHaveBeenCalledWith(delivered, false, false);
      expect(
        logged(logger.error, 'Consumer finished without settling the message, sent to DLQ'),
      ).toHaveLength(1);
    });

    it('returns a message to the queue after a short delay and waits for it on shutdown', async () => {
      jest.useFakeTimers();
      handler.mockImplementation((_message, received) => {
        received.requeue();
        return Promise.resolve();
      });
      const channel = consumerChannel();
      const delivered = message();

      channel.deliver(QUEUES.settled, delivered);
      await jest.advanceTimersByTimeAsync(500);
      expect(channel.nack).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(500);
      expect(channel.nack).toHaveBeenCalledWith(delivered, false, true);
    });

    describe('broker cancellation (DEC-039)', () => {
      it('resubscribes after the broker cancels the subscription', async () => {
        jest.useFakeTimers();
        const channel = consumerChannel();

        channel.cancelByBroker(QUEUES.settled);
        expect(service.isConsuming()).toBe(false);
        expect(await metric('rabbitmq_errors_total', { kind: 'consumer_cancelled' })).toBe(1);
        expect(logged(logger.warn, 'Consumer cancelled by the broker, resubscribing')).toEqual([
          { queue: QUEUES.settled },
        ]);

        const assertions = channel.assertQueue.mock.calls.length;
        await jest.advanceTimersByTimeAsync(1_000);

        // Топология объявлена заново: удалённая очередь создана, подписка восстановлена.
        expect(channel.assertQueue.mock.calls.length).toBeGreaterThan(assertions);
        expect(channel.subscribedTo(QUEUES.settled)).toBe(true);
        expect(service.isConsuming()).toBe(true);
      });

      it('retries the resubscription with a growing delay while it fails', async () => {
        jest.useFakeTimers();
        const channel = consumerChannel();
        channel.consumeError = new Error('NOT_FOUND - no queue');

        channel.cancelByBroker(QUEUES.settled);
        await jest.advanceTimersByTimeAsync(1_000);
        expect(channel.consume).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(1_999);
        expect(channel.consume).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(1);
        expect(channel.consume).toHaveBeenCalledTimes(3);

        channel.consumeError = undefined;
        await jest.advanceTimersByTimeAsync(4_000);
        expect(service.isConsuming()).toBe(true);
      });

      it('ignores a cancellation of a subscription that was already replaced', async () => {
        const channel = consumerChannel();
        const [[, oldCallback]] = channel.consume.mock.calls as [[string, ConsumeCallback]];
        await service.pauseConsuming('database');
        await service.resumeConsuming('database');
        expect(service.isConsuming()).toBe(true);

        oldCallback(null);

        expect(service.isConsuming()).toBe(true);
      });
    });

    describe('pause (DEC-037)', () => {
      it('cancels the subscriptions while paused and subscribes again on resume', async () => {
        const channel = consumerChannel();

        await service.pauseConsuming('database');
        expect(channel.subscribedTo(QUEUES.settled)).toBe(false);
        expect(service.consumerState()).toBe('paused');
        expect(service.pausedFor()).toEqual(['database']);
        expect(await metric('app_consumers_paused', { reason: 'database' })).toBe(1);
        expect(logged(logger.warn, 'Consumers paused')).toEqual([
          { reason: 'database', reasons: ['database'] },
        ]);

        await service.resumeConsuming('database');
        expect(channel.subscribedTo(QUEUES.settled)).toBe(true);
        expect(service.consumerState()).toBe('active');
        expect(await metric('app_consumers_paused', { reason: 'database' })).toBe(0);
      });

      it('stays paused until every reason is cleared', async () => {
        const channel = consumerChannel();
        await service.pauseConsuming('database');
        await service.pauseConsuming('publisher');

        await service.resumeConsuming('database');
        expect(channel.subscribedTo(QUEUES.settled)).toBe(false);
        expect(service.pausedFor()).toEqual(['publisher']);

        await service.resumeConsuming('publisher');
        expect(channel.subscribedTo(QUEUES.settled)).toBe(true);
      });

      it('does not resubscribe after a broker cancellation while paused', async () => {
        jest.useFakeTimers();
        const channel = consumerChannel();
        channel.cancelByBroker(QUEUES.settled);
        await service.pauseConsuming('database');

        await jest.advanceTimersByTimeAsync(5_000);
        expect(channel.subscribedTo(QUEUES.settled)).toBe(false);

        await service.resumeConsuming('database');
        expect(channel.subscribedTo(QUEUES.settled)).toBe(true);
      });
    });

    it('checks that publishing works again and re-declares the topology', async () => {
      const channel = consumerChannel();
      const assertions = channel.assertExchange.mock.calls.length;

      await expect(service.checkPublisher(1_000)).resolves.toBeUndefined();
      expect(channel.assertExchange.mock.calls.length).toBeGreaterThan(assertions);

      connection.emit('blocked', { reason: 'low on disk' });
      await expect(service.checkPublisher(1_000)).rejects.toThrow(
        'RabbitMQ connection is blocked by the broker',
      );
      connection.emit('unblocked');
      await expect(service.checkPublisher(1_000)).resolves.toBeUndefined();
    });

    it('returns messages delivered after shutdown started to the queue unprocessed', async () => {
      const channel = consumerChannel();
      await service.onModuleDestroy();
      expect(channel.subscribedTo(QUEUES.settled)).toBe(false);

      // Сообщение, которое брокер успел отправить до basic.cancel.
      const callback = (channel.consume.mock.calls[0] as [string, ConsumeCallback])[1];
      const late = message({}, 7);
      callback(late);

      expect(handler).not.toHaveBeenCalled();
      expect(channel.nack).toHaveBeenCalledWith(late, false, true);
    });
  });
});
