import { EventEmitter } from 'node:events';

import type { ConsumeMessage } from 'amqplib';
import type { PinoLogger } from 'nestjs-pino';

import { MetricsService } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import {
  BET_DEAD_LETTER_EXCHANGE,
  BET_EVENTS_EXCHANGE,
  BET_EVENTS_QUEUE,
  BET_RETRY_EXCHANGE,
  DEAD_LETTER_QUEUES,
  HEADERS,
  retryQueueName,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import {
  type MessageControls,
  RabbitMQService,
  UnroutableMessageError,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import {
  TopologyNotDeclaredError,
  VERIFIED_EXCHANGES,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.topology';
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
  /** Пассивные проверки (режим verify): exchange.declare / queue.declare с passive=true. */
  readonly checkExchange = jest.fn().mockResolvedValue({});
  readonly checkQueue = jest.fn().mockResolvedValue({ messageCount: 0, consumerCount: 0 });
  readonly prefetch = jest.fn().mockResolvedValue(undefined);
  readonly ack = jest.fn();
  readonly nack = jest.fn();
  readonly close = jest.fn().mockResolvedValue(undefined);
  /** Ошибка следующих подписок (очередь ещё не создана и т.п.). */
  consumeError?: Error;
  /** Ошибка отмены подписки (канал уже закрыт). */
  cancelError?: Error;
  /** Подписка завершается только после этого промиса: basic.consume ещё в пути. */
  consumeGate?: Promise<void>;

  readonly consume = jest.fn((queue: string, callback: ConsumeCallback) => {
    const subscribe = (): Promise<{ consumerTag: string }> => {
      if (this.consumeError) {
        return Promise.reject(this.consumeError);
      }
      this.nextTag += 1;
      const consumerTag = `ctag-${this.nextTag}`;
      this.subscriptions.set(consumerTag, { queue, callback });
      return Promise.resolve({ consumerTag });
    };
    return this.consumeGate ? this.consumeGate.then(subscribe) : subscribe();
  });

  readonly cancel = jest.fn((consumerTag: string) => {
    if (this.cancelError) {
      return Promise.reject(this.cancelError);
    }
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

/** ChannelWrapper amqp-connection-manager: текущий FakeChannel и setup для каждого нового. */
class FakeWrapper extends EventEmitter {
  channel = new FakeChannel();
  private readonly setups: Setup[] = [];
  /** Routing key, для которых брокер вернёт публикацию (нет привязанной очереди). */
  unroutable = new Set<string>();
  publishError?: Error;
  /** Канал не открывается: waitForConnect не завершается. */
  disconnected = false;
  readonly close = jest.fn(() => Promise.resolve());
  /** Завершение setup первого канала: обёртка не отправляет публикации, пока он не завершён. */
  setupDone: Promise<void> = Promise.resolve();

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
      this.setupDone = setup(this.channel);
    }
  }

  async addSetup(setup: Setup): Promise<void> {
    this.setups.push(setup);
    await setup(this.channel);
  }

  readonly removeSetup = jest.fn((setup: Setup) => {
    this.setups.splice(this.setups.indexOf(setup), 1);
    return Promise.resolve();
  });

  waitForConnect(): Promise<void> {
    return this.disconnected ? new Promise<void>(() => undefined) : Promise.resolve();
  }

  /**
   * Переподключение: обёртка открывает новый канал и заново выполняет на нём все setup.
   * Событие 'close' старого канала тест посылает сам — до или после этого вызова.
   */
  async reopen(): Promise<FakeChannel> {
    const previous = this.channel;
    this.channel = new FakeChannel();
    for (const setup of [...this.setups]) {
      await setup(this.channel);
    }
    return previous;
  }
}

class FakeConnection extends EventEmitter {
  readonly wrappers: FakeWrapper[] = [];
  connected = true;
  /** Соединение amqplib, которое amqp-connection-manager отдаёт в поле connection. */
  connection?: {
    createConfirmChannel: jest.Mock<Promise<FakeChannel>, []>;
    createChannel: jest.Mock<Promise<FakeChannel>, []>;
  } = {
    createConfirmChannel: jest.fn(() => Promise.resolve(new FakeChannel())),
    createChannel: jest.fn(() => Promise.resolve(new FakeChannel())),
  };
  readonly close = jest.fn(() => Promise.resolve());

  createChannel(options: { setup?: Setup }): FakeWrapper {
    const wrapper = new FakeWrapper(options.setup);
    this.wrappers.push(wrapper);
    return wrapper;
  }

  isConnected(): boolean {
    return this.connected;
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
    // Режим Worker-а: топологию объявляет сам процесс (RabbitMQModule.forWorker()).
    service = new RabbitMQService(
      unitConfig(),
      logger as unknown as PinoLogger,
      'declare',
      metrics,
    );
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

  /**
   * Поля записей лога с этим сообщением; у записи без полей (logger.info(text)) — {}.
   * Не undefined: toEqual считает [undefined] равным [], и проверка «записи нет» прошла бы.
   */
  function logged(mock: jest.Mock, text: string): unknown[] {
    return (mock.mock.calls as unknown[][])
      .filter((args) => args[args.length - 1] === text)
      .map((args) => (args.length > 1 ? args[0] : {}));
  }

  /** Строка подключения в тексте ошибки драйвера: в логах и метриках её быть не должно. */
  const BROKER_URL = 'amqp://tournament:secret@rabbitmq:5672';
  const REDACTED_URL = 'amqp://[REDACTED]@rabbitmq:5672';

  describe('connection', () => {
    it('counts lost connections and failed attempts and logs them without credentials', async () => {
      connection.emit('disconnect', { err: new Error(`Socket closed abruptly ${BROKER_URL}`) });
      connection.emit('connectFailed', { err: new Error(`connect ECONNREFUSED ${BROKER_URL}`) });

      expect(await metric('rabbitmq_errors_total', { kind: 'connection_lost' })).toBe(1);
      expect(await metric('rabbitmq_errors_total', { kind: 'connect_failed' })).toBe(1);
      expect(logged(logger.warn, 'RabbitMQ connection lost, reconnecting')).toEqual([
        { errorName: 'Error', errorMessage: `Socket closed abruptly ${REDACTED_URL}` },
      ]);
      expect(logged(logger.warn, 'RabbitMQ connection attempt failed')).toEqual([
        { errorName: 'Error', errorMessage: `connect ECONNREFUSED ${REDACTED_URL}` },
      ]);
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret');
    });

    it('reports whether the connection is established', () => {
      expect(service.isConnected()).toBe(true);
      connection.connected = false;
      expect(service.isConnected()).toBe(false);
    });

    it('lets publishing resume after reconnecting to a broker that blocked the old connection', async () => {
      connection.emit('blocked', { reason: `low on disk ${BROKER_URL}` });
      expect(logged(logger.warn, 'RabbitMQ connection blocked by broker')).toEqual([
        { reason: `low on disk ${REDACTED_URL}` },
      ]);
      await expect(service.checkPublisher(1_000)).rejects.toThrow(
        'RabbitMQ connection is blocked by the broker',
      );

      // Новое соединение брокер не блокирует, пока не пришлёт connection.blocked снова.
      connection.emit('connect');
      expect(logged(logger.info, 'RabbitMQ connection established')).toHaveLength(1);
      await expect(service.checkPublisher(1_000)).resolves.toBeUndefined();
    });

    // Публикация в retry-очереди требует, чтобы они существовали: их объявляет и канал публикации.
    it('declares the topology with the configured retry delays on the publisher channel', () => {
      const queues = publisher().channel.assertQueue.mock.calls.map(([queue]) => queue as string);
      expect(queues).toEqual([
        BET_EVENTS_QUEUE,
        retryQueueName(300),
        retryQueueName(600),
        retryQueueName(900),
        DEAD_LETTER_QUEUES.settled,
        DEAD_LETTER_QUEUES.rollback,
      ]);
    });

    it('counts publisher channel errors', async () => {
      publisher().emit('error', new Error('Channel closed by server: 406 (PRECONDITION-FAILED)'));

      expect(await metric('rabbitmq_errors_total', { kind: 'channel_error' })).toBe(1);
      expect(logged(logger.error, 'RabbitMQ publisher channel error')).toEqual([
        {
          errorName: 'Error',
          errorMessage: 'Channel closed by server: 406 (PRECONDITION-FAILED)',
        },
      ]);
    });

    // CLI-скрипт ждёт брокер ограниченное время, а таймер ожидания не держит процесс после ответа.
    it('waits for the publisher channel for a limited time only', async () => {
      jest.useFakeTimers();
      await expect(service.waitForConnection(5_000)).resolves.toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);

      publisher().disconnected = true;
      const waiting = expect(service.waitForConnection(5_000)).rejects.toThrow(
        'RabbitMQ connection timeout',
      );
      await jest.advanceTimersByTimeAsync(5_000);
      await waiting;

      const checking = expect(service.checkPublisher(2_000)).rejects.toThrow(
        'RabbitMQ publisher is not connected',
      );
      await jest.advanceTimersByTimeAsync(2_000);
      await checking;
    });

    it('refuses to work before initialisation', async () => {
      const fresh = new RabbitMQService(
        unitConfig(),
        logger as unknown as PinoLogger,
        'declare',
        metrics,
      );

      expect(fresh.isConnected()).toBe(false);
      await expect(fresh.publishEvent('bet.settled', Buffer.from('{}'), {})).rejects.toThrow(
        'RabbitMQ publisher is not initialised',
      );
      await expect(fresh.consume(BET_EVENTS_QUEUE, jest.fn())).rejects.toThrow(
        'RabbitMQ connection is not initialised',
      );
      await expect(fresh.waitForConnection(1_000)).rejects.toThrow(
        'RabbitMQ publisher is not initialised',
      );
      // Ошибка программы, а не сбой брокера.
      expect(await metric('rabbitmq_errors_total', { kind: 'publish_failed' })).toBe(0);

      // Остановка процесса, который не успел подключиться, проходит без ошибок.
      await expect(fresh.onModuleDestroy()).resolves.toBeUndefined();
      await expect(fresh.onApplicationShutdown()).resolves.toBeUndefined();
    });
  });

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

    /** Аргументы публикации с номером index: exchange, routing key, тело и свойства. */
    function published(index = 0): {
      exchange: string;
      routingKey: string;
      content: Buffer;
      options: Record<string, unknown> & { headers: Record<string, unknown> };
    } {
      const call = publisher().publish.mock.calls[index];
      if (!call) {
        throw new Error(`No publication ${index}`);
      }
      const [exchange, routingKey, content, options] = call as [
        string,
        string,
        Buffer,
        Record<string, unknown> & { headers: Record<string, unknown> },
      ];
      return { exchange, routingKey, content, options };
    }

    /** Сообщение, пришедшее в bet.events.queue из retry-очереди: с заголовками брокера. */
    function retriedMessage(): ConsumeMessage {
      return message({
        [HEADERS.traceparent]: 'trace',
        [HEADERS.retryAttempt]: 1,
        [HEADERS.lastErrorCode]: 'BET_NOT_FOUND',
        [HEADERS.lastErrorAt]: '2026-12-10T09:59:59.000Z',
        [HEADERS.originalRoutingKey]: 'bet.settled',
        [HEADERS.publishId]: 'old-publish',
        [HEADERS.cc]: ['bet.settled'],
        BCC: ['bet.rollback'],
        'x-death': [{ queue: retryQueueName(300), reason: 'expired', count: 1 }],
        'x-first-death-exchange': BET_RETRY_EXCHANGE,
        'x-first-death-queue': retryQueueName(300),
        'x-first-death-reason': 'expired',
        'x-last-death-exchange': BET_RETRY_EXCHANGE,
        'x-last-death-queue': retryQueueName(300),
        'x-last-death-reason': 'expired',
      });
    }

    // §29.1: копия уходит в retry-очередь своей задержки; TTL задаёт очередь, а не сообщение.
    it('publishes the retry copy to the queue of its delay with the event key in CC', async () => {
      jest.useFakeTimers({ now: Date.parse('2026-12-10T10:00:00.000Z') });
      const original = retriedMessage();

      await service.publishRetry(original, {
        eventRoutingKey: 'bet.settled',
        attempt: 2,
        delayMs: 600,
        errorCode: 'BET_VERSION_GAP',
      });

      const { exchange, routingKey, content, options } = published();
      expect([exchange, routingKey, content]).toEqual([
        BET_RETRY_EXCHANGE,
        'retry.600ms',
        original.content,
      ]);
      expect(options).toMatchObject({
        mandatory: true,
        persistent: true,
        messageId: 'message-1',
        correlationId: 'chain-1',
        contentType: 'application/json',
        timestamp: 1_796_896_801,
      });
      expect(options).not.toHaveProperty('expiration');
      // Заголовки брокера (x-death и др.), старый publishId и BCC не переносятся; CC — только ключ
      // типа события: по истечении TTL копия вернётся в bet.events.queue и только туда.
      expect(options.headers).toEqual({
        [HEADERS.traceparent]: 'trace',
        [HEADERS.retryAttempt]: 2,
        [HEADERS.lastErrorCode]: 'BET_VERSION_GAP',
        [HEADERS.lastErrorAt]: '2026-12-10T10:00:00.000Z',
        [HEADERS.originalRoutingKey]: 'bet.settled',
        [HEADERS.cc]: ['bet.settled'],
        [HEADERS.publishId]: expect.not.stringMatching(/^old-publish$/),
      });
    });

    it.each([
      [300, 'retry.300ms'],
      [5_000, 'retry.5s'],
      [30_000, 'retry.30s'],
      [120_000, 'retry.2m'],
    ])('routes a retry delayed by %p ms with the key %s', async (delayMs, expected) => {
      await service.publishRetry(message(), {
        eventRoutingKey: 'bet.rollback',
        attempt: 1,
        delayMs,
        errorCode: 'BET_NOT_FOUND',
      });

      const { routingKey, options } = published();
      expect(routingKey).toBe(expected);
      expect(options.headers[HEADERS.cc]).toEqual(['bet.rollback']);
      expect(options.headers[HEADERS.originalRoutingKey]).toBe('bet.rollback');
    });

    // Сторонний producer мог опубликовать событие вовсе без заголовков.
    it('publishes the retry copy of a message that came without headers', async () => {
      const original = message();
      delete (original.properties as { headers?: unknown }).headers;

      await service.publishRetry(original, {
        eventRoutingKey: 'bet.settled',
        attempt: 1,
        delayMs: 300,
        errorCode: 'BET_NOT_FOUND',
      });

      expect(published().options.headers).toEqual({
        [HEADERS.retryAttempt]: 1,
        [HEADERS.lastErrorCode]: 'BET_NOT_FOUND',
        [HEADERS.lastErrorAt]: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.+Z$/),
        [HEADERS.originalRoutingKey]: 'bet.settled',
        [HEADERS.cc]: ['bet.settled'],
        [HEADERS.publishId]: expect.any(String),
      });
    });

    // Вызывающий решает, что делать: consumer ставит паузу и возвращает сообщение в очередь.
    it('fails the retry when the broker does not confirm the copy', async () => {
      publisher().publishError = new Error('Message was nacked');

      await expect(
        service.publishRetry(message(), {
          eventRoutingKey: 'bet.settled',
          attempt: 1,
          delayMs: 300,
          errorCode: 'BET_NOT_FOUND',
        }),
      ).rejects.toThrow('Message was nacked');
      expect(await metric('rabbitmq_errors_total', { kind: 'publish_failed' })).toBe(1);
    });

    it('fails the retry when no retry queue is bound to the delay', async () => {
      publisher().unroutable.add('retry.7s');

      await expect(
        service.publishRetry(message(), {
          eventRoutingKey: 'bet.settled',
          attempt: 1,
          delayMs: 7_000,
          errorCode: 'BET_NOT_FOUND',
        }),
      ).rejects.toBeInstanceOf(UnroutableMessageError);
    });

    // §29.1, §29.3: явная публикация в DLQ с метаданными отказа.
    it.each([
      ['bet.settled', 'failed.settled'],
      ['bet.rollback', 'failed.rollback'],
    ] as const)(
      'publishes a %s copy to the DLQ with the failure in its headers',
      async (eventRoutingKey, expectedKey) => {
        jest.useFakeTimers({ now: Date.parse('2026-12-10T10:00:00.000Z') });
        const original = retriedMessage();

        await service.publishDeadLetter(original, {
          eventRoutingKey,
          originalRoutingKey: 'retry.300ms',
          errorCode: 'BET_VERSION_GAP',
          errorCategory: 'RETRYABLE',
          attempt: 3,
          eventId: 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e',
          correlationId: 'chain-7',
        });

        const { exchange, routingKey, content, options } = published();
        expect([exchange, routingKey, content]).toEqual([
          BET_DEAD_LETTER_EXCHANGE,
          expectedKey,
          original.content,
        ]);
        expect(options).toMatchObject({
          mandatory: true,
          persistent: true,
          messageId: 'message-1',
          correlationId: 'chain-1',
          timestamp: 1_796_896_801,
        });
        // Тип события, а не ключ retry-копии: redrive вернёт копию в bet.events с этим ключом.
        expect(options.headers).toEqual({
          [HEADERS.traceparent]: 'trace',
          [HEADERS.retryAttempt]: 3,
          [HEADERS.lastErrorCode]: 'BET_NOT_FOUND',
          [HEADERS.lastErrorAt]: '2026-12-10T09:59:59.000Z',
          [HEADERS.originalRoutingKey]: eventRoutingKey,
          [HEADERS.errorCode]: 'BET_VERSION_GAP',
          [HEADERS.errorCategory]: 'RETRYABLE',
          [HEADERS.failedAt]: '2026-12-10T10:00:00.000Z',
          [HEADERS.eventId]: 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e',
          [HEADERS.correlationId]: 'chain-7',
          [HEADERS.publishId]: expect.not.stringMatching(/^old-publish$/),
        });
      },
    );

    // Неизвестный тип (сообщение в очереди в обход bet.events) — карантин в DLQ settlement.
    it('quarantines a message of an unknown type in the settlement DLQ', async () => {
      const original = message();

      await service.publishDeadLetter(original, {
        eventRoutingKey: undefined,
        originalRoutingKey: BET_EVENTS_QUEUE,
        errorCode: 'VALIDATION_FAILED',
        errorCategory: 'PERMANENT',
        attempt: 0,
      });

      const { exchange, routingKey, options } = published();
      expect([exchange, routingKey]).toEqual([BET_DEAD_LETTER_EXCHANGE, 'failed.settled']);
      expect(options.headers[HEADERS.originalRoutingKey]).toBe(BET_EVENTS_QUEUE);
      expect(options.headers).not.toHaveProperty(HEADERS.eventId);
      expect(options.headers).not.toHaveProperty(HEADERS.correlationId);
      expect(options.headers).not.toHaveProperty(HEADERS.cc);
    });

    // Вызывающий отклоняет оригинал без requeue: копия уйдёт в DLQ через DLX очереди.
    it('fails the dead-letter publication the broker did not confirm', async () => {
      publisher().publishError = new Error('Message was nacked');

      await expect(
        service.publishDeadLetter(message(), {
          eventRoutingKey: 'bet.settled',
          originalRoutingKey: 'bet.settled',
          errorCode: 'PLAYER_NOT_FOUND',
          errorCategory: 'PERMANENT',
          attempt: 0,
        }),
      ).rejects.toThrow('Message was nacked');
    });

    it('logs a returned message without a publish ID and fails no publication because of it', async () => {
      publisher().channel.emit('return', {
        content: Buffer.from('{}'),
        fields: { exchange: BET_EVENTS_EXCHANGE, routingKey: 'bet.other', replyCode: 312 },
        properties: {},
      });

      expect(
        logged(logger.warn, 'Message returned by the broker: no queue is bound to the routing key'),
      ).toEqual([{ exchange: BET_EVENTS_EXCHANGE, routingKey: 'bet.other', replyCode: 312 }]);
      await expect(
        service.publishEvent('bet.settled', Buffer.from('{}'), {}),
      ).resolves.toBeUndefined();
    });
  });

  // Отдельный канал amqplib для dlq:redrive (DEC-041).
  describe('service channel', () => {
    const amqplib = (): NonNullable<FakeConnection['connection']> =>
      connection.connection as NonNullable<FakeConnection['connection']>;

    it('opens a confirm channel with the topology declared and counts its errors', async () => {
      const channel = (await service.openChannel(1_000)) as unknown as FakeChannel;

      expect(amqplib().createConfirmChannel).toHaveBeenCalledTimes(1);
      // Топология с задержками retry из конфигурации: служебный канал видит те же очереди.
      expect(channel.assertQueue.mock.calls.map(([queue]) => queue as string)).toEqual([
        BET_EVENTS_QUEUE,
        retryQueueName(300),
        retryQueueName(600),
        retryQueueName(900),
        DEAD_LETTER_QUEUES.settled,
        DEAD_LETTER_QUEUES.rollback,
      ]);
      // Без обработчика ошибка канала (EventEmitter 'error') завершила бы процесс.
      channel.emit('error', new Error(`Channel closed by server: 406 ${BROKER_URL}`));
      expect(await metric('rabbitmq_errors_total', { kind: 'channel_error' })).toBe(1);
      expect(logged(logger.error, 'RabbitMQ service channel error')).toEqual([
        { errorName: 'Error', errorMessage: `Channel closed by server: 406 ${REDACTED_URL}` },
      ]);
    });

    it('closes the channel when the topology cannot be declared', async () => {
      const broken = new FakeChannel();
      broken.assertQueue.mockRejectedValue(new Error('PRECONDITION_FAILED - inequivalent arg'));
      broken.close.mockRejectedValue(new Error('Channel already closed'));
      amqplib().createConfirmChannel.mockResolvedValueOnce(broken);

      await expect(service.openChannel(1_000)).rejects.toThrow('PRECONDITION_FAILED');
      expect(broken.close).toHaveBeenCalledTimes(1);
    });

    it('fails when the connection is not established', async () => {
      connection.connection = undefined;

      await expect(service.openChannel(1_000)).rejects.toThrow(
        'RabbitMQ connection is not established',
      );
    });

    it('gives up when the broker does not open the channel in time', async () => {
      jest.useFakeTimers();
      amqplib().createConfirmChannel.mockReturnValueOnce(new Promise<FakeChannel>(() => undefined));

      const opening = expect(service.openChannel(3_000)).rejects.toThrow(
        'RabbitMQ channel open timeout',
      );
      await jest.advanceTimersByTimeAsync(3_000);
      await opening;
    });
  });

  // API и CLI (RabbitMQModule.forApi() / forCli()): права configure у их пользователей нет,
  // топологию объявляет Worker (§31.4).
  describe('topology mode verify (API, CLI)', () => {
    let verifier: RabbitMQService;
    /** Ответ брокера на пассивную проверку отсутствующего exchange: канал закрыт с кодом 404. */
    const NOT_FOUND = Object.assign(
      new Error(
        'Operation failed: ExchangeDeclare; 404 (NOT-FOUND) with message ' +
          `"NOT_FOUND - no exchange 'bet.events' in vhost '/'"`,
      ),
      { code: 404 },
    );
    const MISSING_REASON = "NOT_FOUND - no exchange 'bet.events' in vhost '/'";
    const NOT_DECLARED_LOG =
      'RabbitMQ topology is not declared yet: the Worker declares it; ' +
      'not ready and not publishing until then';

    const amqplib = (): NonNullable<FakeConnection['connection']> =>
      connection.connection as NonNullable<FakeConnection['connection']>;
    /** Каналы пассивных проверок: отдельные от канала публикации. */
    const checkChannels = async (): Promise<FakeChannel[]> =>
      Promise.all(
        amqplib().createChannel.mock.results.map((result) => result.value as Promise<FakeChannel>),
      );
    /** Брокер без топологии: каждая следующая проверка получает 404. */
    const topologyMissing = (): void => {
      amqplib().createChannel.mockImplementation(() => {
        const channel = new FakeChannel();
        channel.checkExchange.mockRejectedValue(NOT_FOUND);
        return Promise.resolve(channel);
      });
    };
    const topologyDeclared = (): void => {
      amqplib().createChannel.mockImplementation(() => Promise.resolve(new FakeChannel()));
    };

    beforeEach(() => {
      // Свежее соединение: внешний beforeEach уже создал сервис Worker-а на прежнем.
      connection = new FakeConnection();
      logger.info.mockClear();
      logger.warn.mockClear();
      verifier = new RabbitMQService(
        unitConfig(),
        logger as unknown as PinoLogger,
        'verify',
        metrics,
      );
    });

    it('never declares the topology and checks it passively on a separate channel', async () => {
      verifier.onModuleInit();
      await publisher().setupDone;

      // Канал публикации ничего не объявляет: ACCESS_REFUSED закрыл бы его.
      expect(publisher().channel.assertExchange).not.toHaveBeenCalled();
      expect(publisher().channel.assertQueue).not.toHaveBeenCalled();
      expect(publisher().channel.bindQueue).not.toHaveBeenCalled();
      const [check] = await checkChannels();
      expect(check?.checkExchange.mock.calls.map(([name]) => name as string)).toEqual([
        ...VERIFIED_EXCHANGES,
      ]);
      // Только bet.events: пассивную проверку брокер разрешает лишь при каком-либо праве на
      // ресурс, а у API и CLI есть только write на bet.events.
      expect(VERIFIED_EXCHANGES).toEqual([BET_EVENTS_EXCHANGE]);
      expect(check?.checkQueue).not.toHaveBeenCalled();
      expect(check?.close).toHaveBeenCalledTimes(1);
      expect(verifier.topology).toBe('verify');
      await expect(verifier.topologyReady()).resolves.toBe(true);
      expect(logged(logger.info, 'RabbitMQ topology is in place')).toHaveLength(1);
    });

    it('holds publications until the Worker declares the topology and logs the reason once', async () => {
      jest.useFakeTimers();
      topologyMissing();
      verifier.onModuleInit();
      let ready = false;
      void publisher().setupDone.then(() => {
        ready = true;
      });

      await jest.advanceTimersByTimeAsync(3_000);
      expect(ready).toBe(false);
      await expect(verifier.topologyReady()).resolves.toBe(false);
      // Проверка раз в секунду, а в логе — одна запись с причиной, без повторов.
      expect(amqplib().createChannel.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(logged(logger.warn, NOT_DECLARED_LOG)).toEqual([
        { reason: MISSING_REASON, mode: 'verify' },
      ]);
      // Канал проверки закрывается, даже когда брокер его уже закрыл (ошибка игнорируется).
      for (const channel of await checkChannels()) {
        expect(channel.close).toHaveBeenCalledTimes(1);
      }

      topologyDeclared();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(ready).toBe(true);
      expect(logged(logger.info, 'RabbitMQ topology is in place')).toHaveLength(1);
      // Готовность — по результату последней проверки (кеш TTL), без нового канала.
      const checks = amqplib().createChannel.mock.calls.length;
      await expect(verifier.topologyReady()).resolves.toBe(true);
      expect(amqplib().createChannel.mock.calls.length).toBe(checks);
    });

    it('reports the missing topology instead of a bare timeout to a CLI waiting for it', async () => {
      jest.useFakeTimers();
      topologyMissing();
      verifier.onModuleInit();
      publisher().disconnected = true;

      const waiting = expect(verifier.waitForConnection(2_000)).rejects.toThrow(
        new TopologyNotDeclaredError(MISSING_REASON),
      );
      await jest.advanceTimersByTimeAsync(2_000);
      await waiting;
    });

    it('caches the readiness answer and shares one check between concurrent callers', async () => {
      jest.useFakeTimers();
      verifier.onModuleInit();
      await publisher().setupDone;
      const before = amqplib().createChannel.mock.calls.length;

      // Кеш действует 5 секунд: readiness опрашивают Docker и Prometheus.
      await jest.advanceTimersByTimeAsync(5_000);
      const answers = await Promise.all([verifier.topologyReady(), verifier.topologyReady()]);
      expect(answers).toEqual([true, true]);
      expect(amqplib().createChannel.mock.calls.length).toBe(before + 1);

      // Без соединения — не готов, без попытки открыть канал.
      connection.connected = false;
      await expect(verifier.topologyReady()).resolves.toBe(false);
      expect(amqplib().createChannel.mock.calls.length).toBe(before + 1);
    });

    it('does not blame the topology for other failures of the check', async () => {
      jest.useFakeTimers();
      // Например, у пользователя нет ни одного права на проверяемый exchange.
      const refused =
        'Operation failed: ExchangeDeclare; 403 (ACCESS-REFUSED) with message ' +
        `"ACCESS_REFUSED - configure access to exchange 'bet.events' in vhost '/' refused"`;
      amqplib().createChannel.mockImplementation(() => {
        const channel = new FakeChannel();
        channel.checkExchange.mockRejectedValue(Object.assign(new Error(refused), { code: 403 }));
        return Promise.resolve(channel);
      });
      verifier.onModuleInit();
      publisher().disconnected = true;

      await expect(verifier.topologyReady()).resolves.toBe(false);
      expect(logged(logger.warn, NOT_DECLARED_LOG)).toEqual([]);
      expect(
        logged(
          logger.warn,
          'RabbitMQ topology check failed: not ready and not publishing until it passes',
        ),
      ).toEqual([{ reason: refused, mode: 'verify' }]);
      const waiting = verifier.waitForConnection(2_000).then(
        () => undefined,
        (error: unknown) => error,
      );
      await jest.advanceTimersByTimeAsync(2_000);
      const error = await waiting;
      expect(error).not.toBeInstanceOf(TopologyNotDeclaredError);
      expect(error).toEqual(new Error(`RabbitMQ topology check failed (${refused})`));
    });

    it('opens the service channel for dlq:redrive with a passive check only', async () => {
      verifier.onModuleInit();
      const channel = (await verifier.openChannel(1_000)) as unknown as FakeChannel;

      expect(channel.assertExchange).not.toHaveBeenCalled();
      expect(channel.assertQueue).not.toHaveBeenCalled();
      expect(channel.checkExchange.mock.calls.map(([name]) => name as string)).toEqual([
        BET_EVENTS_EXCHANGE,
      ]);
      expect(channel.checkQueue).not.toHaveBeenCalled();
    });

    it('closes the service channel and explains when the topology is missing', async () => {
      verifier.onModuleInit();
      await publisher().setupDone;
      const missing = new FakeChannel();
      missing.checkExchange.mockRejectedValue(NOT_FOUND);
      amqplib().createConfirmChannel.mockResolvedValueOnce(missing);

      await expect(verifier.openChannel(1_000)).rejects.toThrow(
        new TopologyNotDeclaredError(MISSING_REASON),
      );
      expect(missing.close).toHaveBeenCalledTimes(1);
    });

    it('refuses to consume: only the Worker consumes messages', async () => {
      verifier.onModuleInit();

      await expect(verifier.consume(BET_EVENTS_QUEUE, () => Promise.resolve())).rejects.toThrow(
        'Only the Worker consumes messages: use RabbitMQModule.forWorker()',
      );
      expect(connection.wrappers).toHaveLength(1);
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
      await service.consume(BET_EVENTS_QUEUE, handler);
    });

    async function settle(): Promise<void> {
      await new Promise((resolve) => setImmediate(resolve));
    }

    it('subscribes with manual acknowledgements and the configured prefetch', () => {
      const channel = consumerChannel();
      // §8.2: по умолчанию одно сообщение в обработке — события ставки строго по порядку.
      expect(channel.prefetch).toHaveBeenCalledWith(1);
      expect(channel.consume).toHaveBeenCalledWith(BET_EVENTS_QUEUE, expect.any(Function), {
        noAck: false,
      });
      expect(service.isConsuming()).toBe(true);
      expect(service.consumerState()).toBe('active');
    });

    // Брокер может передать больше одного неподтверждённого сообщения (повторная доставка
    // после переподключения): обработчики всё равно выполняются строго по одному (§27.5).
    it('processes delivered messages strictly one at a time in delivery order', async () => {
      const channel = consumerChannel();
      const started: number[] = [];
      const releases: Array<() => void> = [];
      handler.mockImplementation((delivered: ConsumeMessage, received: MessageControls) => {
        started.push(delivered.fields.deliveryTag);
        return new Promise<void>((resolve) => {
          releases.push(() => {
            received.ack();
            resolve();
          });
        });
      });

      channel.deliver(BET_EVENTS_QUEUE, message({}, 1));
      channel.deliver(BET_EVENTS_QUEUE, message({}, 2));
      await settle();
      expect(started).toEqual([1]);

      releases[0]?.();
      await settle();
      await settle();
      expect(started).toEqual([1, 2]);
      expect(channel.ack).toHaveBeenCalledTimes(1);

      releases[1]?.();
      await settle();
      await settle();
      expect(channel.ack).toHaveBeenCalledTimes(2);
    });

    // Канал consumer'а объявляет топологию до подписки: очередь существует к basic.consume.
    it('declares the topology before it subscribes', () => {
      const channel = consumerChannel();
      const [declared] = channel.assertQueue.mock.invocationCallOrder;
      const [subscribed] = channel.consume.mock.invocationCallOrder;
      expect(declared).toBeLessThan(subscribed as number);
      expect(channel.assertQueue).toHaveBeenCalledWith(
        BET_EVENTS_QUEUE,
        expect.objectContaining({
          arguments: expect.objectContaining({ 'x-single-active-consumer': true }) as unknown,
        }),
      );
    });

    // Повторный ack того же delivery tag брокер считает ошибкой и закрывает канал.
    it('settles each message exactly once', async () => {
      const channel = consumerChannel();
      channel.deliver(BET_EVENTS_QUEUE, message());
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

      channel.deliver(BET_EVENTS_QUEUE, delivered);
      await settle();

      expect(channel.nack).toHaveBeenCalledWith(delivered, false, false);
      expect(await metric('app_unhandled_errors_total', { source: 'consumer' })).toBe(1);
      expect(logged(logger.error, 'Unhandled consumer error, message sent to DLQ')).toEqual([
        expect.objectContaining({ queue: BET_EVENTS_QUEUE, errorMessage: 'handler bug' }),
      ]);
    });

    it('sends a message to the DLQ when the handler finishes without settling it', async () => {
      handler.mockResolvedValue(undefined);
      const channel = consumerChannel();
      const delivered = message();

      channel.deliver(BET_EVENTS_QUEUE, delivered);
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

      channel.deliver(BET_EVENTS_QUEUE, delivered);
      const stopping = service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(500);
      expect(channel.nack).not.toHaveBeenCalled();
      expect(logged(logger.info, 'Graceful shutdown: consumers stopped')).toEqual([]);

      await jest.advanceTimersByTimeAsync(500);
      expect(channel.nack).toHaveBeenCalledWith(delivered, false, true);
      await stopping;
      expect(logged(logger.info, 'Graceful shutdown: consumers stopped')).toHaveLength(1);
    });

    // Во время остановки новых доставок уже не будет: ждать перед NACK незачем.
    it('returns a message to the queue at once when shutdown is under way', async () => {
      jest.useFakeTimers();
      let requeue!: () => void;
      handler.mockImplementation(
        (_message, received) =>
          new Promise<void>((resolve) => {
            requeue = () => {
              received.requeue();
              resolve();
            };
          }),
      );
      const channel = consumerChannel();
      const delivered = message();
      channel.deliver(BET_EVENTS_QUEUE, delivered);

      const stopping = service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(0);
      requeue();
      await jest.advanceTimersByTimeAsync(0);
      expect(channel.nack).toHaveBeenCalledWith(delivered, false, true);
      await stopping;
    });

    describe('broker cancellation (DEC-039)', () => {
      it('resubscribes after the broker cancels the subscription', async () => {
        jest.useFakeTimers();
        const channel = consumerChannel();

        channel.cancelByBroker(BET_EVENTS_QUEUE);
        expect(service.isConsuming()).toBe(false);
        expect(await metric('rabbitmq_errors_total', { kind: 'consumer_cancelled' })).toBe(1);
        expect(logged(logger.warn, 'Consumer cancelled by the broker, resubscribing')).toEqual([
          { queue: BET_EVENTS_QUEUE },
        ]);

        const assertions = channel.assertQueue.mock.calls.length;
        await jest.advanceTimersByTimeAsync(1_000);

        // Топология объявлена заново: удалённая очередь создана, подписка восстановлена.
        expect(channel.assertQueue.mock.calls.length).toBeGreaterThan(assertions);
        expect(channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(true);
        expect(service.isConsuming()).toBe(true);
      });

      it('retries the resubscription with a growing delay while it fails', async () => {
        jest.useFakeTimers();
        const channel = consumerChannel();
        channel.consumeError = new Error('NOT_FOUND - no queue');

        channel.cancelByBroker(BET_EVENTS_QUEUE);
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
        expect(channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(false);
        expect(service.consumerState()).toBe('paused');
        expect(service.pausedFor()).toEqual(['database']);
        expect(await metric('app_consumers_paused', { reason: 'database' })).toBe(1);
        expect(logged(logger.warn, 'Consumers paused')).toEqual([
          { reason: 'database', reasons: ['database'] },
        ]);

        await service.resumeConsuming('database');
        expect(channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(true);
        expect(service.consumerState()).toBe('active');
        expect(await metric('app_consumers_paused', { reason: 'database' })).toBe(0);
      });

      it('stays paused until every reason is cleared', async () => {
        const channel = consumerChannel();
        await service.pauseConsuming('database');
        await service.pauseConsuming('publisher');

        await service.resumeConsuming('database');
        expect(channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(false);
        expect(service.pausedFor()).toEqual(['publisher']);

        await service.resumeConsuming('publisher');
        expect(channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(true);
      });

      it('does not resubscribe after a broker cancellation while paused', async () => {
        jest.useFakeTimers();
        const channel = consumerChannel();
        channel.cancelByBroker(BET_EVENTS_QUEUE);
        await service.pauseConsuming('database');

        await jest.advanceTimersByTimeAsync(5_000);
        expect(channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(false);

        await service.resumeConsuming('database');
        expect(channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(true);
      });

      it('counts a pause reason once and ignores the removal of an absent one', async () => {
        await service.resumeConsuming('database'); // паузы не было
        expect(logged(logger.info, 'Consumers resumed')).toEqual([]);

        await service.pauseConsuming('database');
        await service.pauseConsuming('database');
        expect(logged(logger.warn, 'Consumers paused')).toHaveLength(1);
        expect(consumerChannel().cancel).toHaveBeenCalledTimes(1);

        await service.resumeConsuming('publisher');
        expect(service.pausedFor()).toEqual(['database']);
      });

      it('stays paused when the broker cannot cancel the subscription', async () => {
        const channel = consumerChannel();
        channel.cancelError = new Error('Channel closed');

        await service.pauseConsuming('database');
        expect(logged(logger.warn, 'Failed to cancel consumer')).toEqual([
          { queue: BET_EVENTS_QUEUE, errorName: 'Error', errorMessage: 'Channel closed' },
        ]);
        expect(service.consumerState()).toBe('paused');

        channel.cancelError = undefined;
        await service.resumeConsuming('database');
        expect(service.consumerState()).toBe('active');
      });

      it('retries a subscription that failed when the pause ended', async () => {
        jest.useFakeTimers();
        const channel = consumerChannel();
        await service.pauseConsuming('database');
        channel.consumeError = new Error('NOT_FOUND - no queue');

        await expect(service.resumeConsuming('database')).resolves.toBeUndefined();
        expect(logged(logger.warn, 'Failed to resume consumer, retrying')).toEqual([
          { queue: BET_EVENTS_QUEUE, errorName: 'Error', errorMessage: 'NOT_FOUND - no queue' },
        ]);
        expect(service.consumerState()).toBe('inactive');

        channel.consumeError = undefined;
        await jest.advanceTimersByTimeAsync(1_000);
        expect(channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(true);
        expect(service.consumerState()).toBe('active');
      });

      // basic.consume уже отправлен, когда началась пауза: подписка, пришедшая после неё,
      // отменяется сразу, иначе consumer принимал бы сообщения во время паузы.
      it('cancels a subscription that completes after a pause began', async () => {
        const channel = consumerChannel();
        await service.pauseConsuming('database');
        let release!: () => void;
        channel.consumeGate = new Promise<void>((resolve) => {
          release = resolve;
        });

        const resuming = service.resumeConsuming('database');
        await settle();
        await service.pauseConsuming('publisher');
        release();
        await resuming;

        expect(channel.consume).toHaveBeenCalledTimes(2);
        expect(channel.cancel).toHaveBeenCalledTimes(2);
        expect(channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(false);
        expect(service.consumerState()).toBe('paused');
      });
    });

    describe('channel lifecycle', () => {
      const consumerWrapper = (): FakeWrapper => connection.wrappers[1] as FakeWrapper;

      it('marks the consumer inactive when its channel closes and subscribes on the new channel', async () => {
        const old = consumerWrapper().channel;

        old.emit('close');
        expect(service.consumerState()).toBe('inactive');

        await consumerWrapper().reopen();
        expect(consumerWrapper().channel).not.toBe(old);
        expect(consumerWrapper().channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(true);
        expect(service.consumerState()).toBe('active');
      });

      it('ignores a late close of the channel it already replaced', async () => {
        const old = await consumerWrapper().reopen();
        expect(service.consumerState()).toBe('active');

        old.emit('close');
        expect(service.consumerState()).toBe('active');
        // Проверка публикации объявляет топологию на текущем канале, а не на закрытом.
        const fresh = consumerWrapper().channel;
        const assertions = fresh.assertExchange.mock.calls.length;
        await service.checkPublisher(1_000);
        expect(fresh.assertExchange.mock.calls.length).toBeGreaterThan(assertions);
      });

      // DEC-037: пауза переживает переподключение, иначе новый канал принимал бы сообщения
      // при недоступной PostgreSQL.
      it('does not subscribe on a reopened channel while paused', async () => {
        await service.pauseConsuming('database');

        await consumerWrapper().reopen();
        const fresh = consumerWrapper().channel;
        expect(fresh.prefetch).toHaveBeenCalledWith(1);
        expect(fresh.consume).not.toHaveBeenCalled();
        expect(service.consumerState()).toBe('paused');

        await service.resumeConsuming('database');
        expect(fresh.subscribedTo(BET_EVENTS_QUEUE)).toBe(true);
      });

      it('subscribes on the reopened channel when the pause ended while the channel was closed', async () => {
        await service.pauseConsuming('database');
        consumerWrapper().channel.emit('close');

        await service.resumeConsuming('database');
        expect(service.consumerState()).toBe('inactive');
        expect(logged(logger.warn, 'Failed to resume consumer, retrying')).toEqual([]);

        await consumerWrapper().reopen();
        expect(service.consumerState()).toBe('active');
      });

      it('counts consumer channel errors', async () => {
        consumerWrapper().emit('error', new Error('Channel closed by server: 404 (NOT-FOUND)'));

        expect(await metric('rabbitmq_errors_total', { kind: 'channel_error' })).toBe(1);
        expect(logged(logger.error, 'RabbitMQ consumer channel error')).toEqual([
          {
            queue: BET_EVENTS_QUEUE,
            errorName: 'Error',
            errorMessage: 'Channel closed by server: 404 (NOT-FOUND)',
          },
        ]);
      });

      // Канал закрылся во время обработки: ack уже невозможен, брокер доставит сообщение снова.
      it('counts an acknowledgement on a closed channel and finishes the message', async () => {
        const channel = consumerChannel();
        channel.ack.mockImplementation(() => {
          throw new Error('Channel closed');
        });

        channel.deliver(BET_EVENTS_QUEUE, message());
        await settle();

        expect(await metric('rabbitmq_errors_total', { kind: 'ack_failed' })).toBe(1);
        expect(
          logged(logger.warn, 'Channel closed before acknowledgement, message will be redelivered'),
        ).toEqual([
          { queue: BET_EVENTS_QUEUE, errorName: 'Error', errorMessage: 'Channel closed' },
        ]);
        // Обработка завершена: остановка не ждёт это сообщение.
        await service.onModuleDestroy();
        expect(logged(logger.info, 'Waiting for in-flight messages')).toEqual([]);
      });
    });

    describe('graceful shutdown', () => {
      it('stops taking messages, waits for the ones in flight and then closes', async () => {
        let finish!: () => void;
        handler.mockImplementation(
          (_message, received) =>
            new Promise<void>((resolve) => {
              finish = () => {
                received.ack();
                resolve();
              };
            }),
        );
        const wrapper = connection.wrappers[1] as FakeWrapper;
        const channel = wrapper.channel;
        channel.deliver(BET_EVENTS_QUEUE, message());
        await settle();

        const stopping = service.onModuleDestroy();
        await settle();
        expect(channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(false);
        expect(logged(logger.info, 'Waiting for in-flight messages')).toEqual([{ inFlight: 1 }]);
        expect(logged(logger.info, 'Graceful shutdown: consumers stopped')).toEqual([]);

        finish();
        await stopping;
        expect(channel.ack).toHaveBeenCalledTimes(1);
        expect(logged(logger.info, 'Graceful shutdown: consumers stopped')).toHaveLength(1);
        expect(logged(logger.warn, 'Shutdown timeout reached with messages in flight')).toEqual([]);

        // Переподключение во время остановки не возобновляет подписку.
        await wrapper.reopen();
        expect(wrapper.channel.prefetch).not.toHaveBeenCalled();
        expect(wrapper.channel.consume).not.toHaveBeenCalled();

        await service.onApplicationShutdown();
        expect(wrapper.close).toHaveBeenCalledTimes(1);
        expect(publisher().close).toHaveBeenCalledTimes(1);
        expect(connection.close).toHaveBeenCalledTimes(1);
        // Соединение закрывается последним: каналы закрываются штатно, а не обрывом.
        const [connectionClosedAt] = connection.close.mock.invocationCallOrder;
        expect(connectionClosedAt).toBeGreaterThan(
          Math.max(...wrapper.close.mock.invocationCallOrder),
        );
        expect(connectionClosedAt).toBeGreaterThan(
          Math.max(...publisher().close.mock.invocationCallOrder),
        );
        expect(logged(logger.info, 'RabbitMQ connection closed')).toHaveLength(1);
      });

      it('stops waiting after SHUTDOWN_TIMEOUT_MS and leaves the message to the broker', async () => {
        jest.useFakeTimers();
        handler.mockImplementation(() => new Promise<void>(() => undefined));
        const channel = consumerChannel();
        channel.deliver(BET_EVENTS_QUEUE, message());
        const timeoutMs = unitConfig().shutdownTimeoutMs;

        const stopping = service.onModuleDestroy();
        await jest.advanceTimersByTimeAsync(timeoutMs - 1);
        expect(logged(logger.warn, 'Shutdown timeout reached with messages in flight')).toEqual([]);

        await jest.advanceTimersByTimeAsync(1);
        await stopping;
        expect(logged(logger.warn, 'Shutdown timeout reached with messages in flight')).toEqual([
          { inFlight: 1 },
        ]);
        expect(logged(logger.info, 'Graceful shutdown: consumers stopped')).toHaveLength(1);
        // Сообщение не подтверждено: после закрытия канала брокер доставит его снова.
        expect(channel.ack).not.toHaveBeenCalled();
        expect(channel.nack).not.toHaveBeenCalled();
      });

      it('neither resumes nor resubscribes once shutdown started', async () => {
        jest.useFakeTimers();
        const channel = consumerChannel();
        const [[, callback]] = channel.consume.mock.calls as [[string, ConsumeCallback]];
        channel.cancelByBroker(BET_EVENTS_QUEUE); // повторная подписка запланирована
        await service.pauseConsuming('database');

        await service.onModuleDestroy();
        expect(jest.getTimerCount()).toBe(0);
        await service.resumeConsuming('database');
        callback(null); // поздняя отмена от брокера
        expect(jest.getTimerCount()).toBe(0);
        await jest.advanceTimersByTimeAsync(60_000);

        expect(channel.consume).toHaveBeenCalledTimes(1);
        expect(logged(logger.info, 'Consumers resumed')).toEqual([]);
      });

      it('finishes shutdown even when closing the channels fails', async () => {
        const wrapper = connection.wrappers[1] as FakeWrapper;
        wrapper.removeSetup.mockRejectedValueOnce(new Error('Channel closed'));
        wrapper.close.mockRejectedValueOnce(new Error('Channel closed'));
        publisher().close.mockRejectedValueOnce(new Error('Channel closed'));
        connection.close.mockRejectedValueOnce(new Error('Connection closed'));

        await expect(service.onModuleDestroy()).resolves.toBeUndefined();
        await expect(service.onApplicationShutdown()).resolves.toBeUndefined();
        expect(connection.close).toHaveBeenCalledTimes(1);
        expect(logged(logger.info, 'RabbitMQ connection closed')).toHaveLength(1);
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
      expect(channel.subscribedTo(BET_EVENTS_QUEUE)).toBe(false);

      // Сообщение, которое брокер успел отправить до basic.cancel.
      const callback = (channel.consume.mock.calls[0] as [string, ConsumeCallback])[1];
      const late = message({}, 7);
      callback(late);

      expect(handler).not.toHaveBeenCalled();
      expect(channel.nack).toHaveBeenCalledWith(late, false, true);
    });
  });
});
