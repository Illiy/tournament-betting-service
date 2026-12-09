import {
  Inject,
  Injectable,
  Optional,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import amqp, { type AmqpConnectionManager, type ChannelWrapper } from 'amqp-connection-manager';
import type { Channel, ConfirmChannel, ConsumeMessage, Options } from 'amqplib';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { appConfig } from '../../config/configuration';
import { describeError, redactCredentials } from '../../common/utils/sanitize.util';
import { sleep } from '../../common/utils/sleep.util';
import { MetricsService, type RabbitMQErrorKind } from '../metrics/metrics.service';
import {
  BET_EVENTS_EXCHANGE,
  BET_EVENTS_RETRY_EXCHANGE,
  BROKER_DEATH_HEADERS,
  HEADERS,
} from './rabbitmq.constants';
import { assertTopology } from './rabbitmq.topology';

/** Подтверждение сообщения в том канале, из которого оно получено. */
export interface MessageControls {
  /** Успешная обработка (после COMMIT) или дубликат. */
  ack(): void;
  /** Reject без requeue: брокер отправит сообщение в DLX → DLQ. */
  reject(): void;
  /** Вернуть сообщение в очередь (только при сбое публикации в retry). */
  requeue(): void;
}

export type MessageHandler = (message: ConsumeMessage, controls: MessageControls) => Promise<void>;

interface ConsumerRegistration {
  queue: string;
  handler: MessageHandler;
  wrapper: ChannelWrapper;
  setup: (channel: ConfirmChannel) => Promise<void>;
  /** Текущий канал и consumer tag; пусто, пока подписка не активна. */
  active?: { channel: Channel; consumerTag: string };
}

export interface RetryPublication {
  attempt: number;
  delayMs: number;
  errorCode: string;
}

/** Свойства AMQP-сообщения, которые переносятся в копию для retry (в amqplib они типизированы как any). */
interface AmqpMessageProperties {
  contentType?: string;
  contentEncoding?: string;
  messageId?: string;
  correlationId?: string;
  type?: string;
  appId?: string;
  timestamp?: number;
}

const HEARTBEAT_SECONDS = 15;
const RECONNECT_SECONDS = 2;
const PUBLISH_TIMEOUT_MS = 10_000;
const REQUEUE_DELAY_MS = 1_000;

/**
 * Подключение к RabbitMQ: каналы, топология, публикация с publisher confirms,
 * consumers с ручным подтверждением и ограниченным prefetch (§8.2),
 * корректное закрытие при остановке приложения.
 *
 * Соединение восстанавливается автоматически; при каждом переподключении
 * заново объявляется топология и возобновляются подписки.
 */
@Injectable()
export class RabbitMQService implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown {
  private connection?: AmqpConnectionManager;
  private publisher?: ChannelWrapper;
  private readonly consumers: ConsumerRegistration[] = [];
  private readonly inFlight = new Set<Promise<void>>();
  private stopping = false;

  constructor(
    @Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(RabbitMQService.name) private readonly logger: PinoLogger,
    // Нет в процессах без /metrics (CLI-скрипты): там ошибки только логируются.
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  onModuleInit(): void {
    const connection = amqp.connect([this.config.rabbitmq.url], {
      heartbeatIntervalInSeconds: HEARTBEAT_SECONDS,
      reconnectTimeInSeconds: RECONNECT_SECONDS,
    });
    connection.on('connect', () => this.logger.info('RabbitMQ connection established'));
    connection.on('disconnect', ({ err }) => {
      this.countError('connection_lost');
      this.logger.warn({ ...describeError(err) }, 'RabbitMQ connection lost, reconnecting');
    });
    connection.on('connectFailed', ({ err }) => {
      this.countError('connect_failed');
      this.logger.warn({ ...describeError(err) }, 'RabbitMQ connection attempt failed');
    });
    connection.on('blocked', ({ reason }) =>
      this.logger.warn(
        { reason: redactCredentials(String(reason)) },
        'RabbitMQ connection blocked by broker',
      ),
    );
    connection.on('unblocked', () => this.logger.info('RabbitMQ connection unblocked'));

    this.connection = connection;
    this.publisher = connection.createChannel({
      name: 'publisher',
      confirm: true,
      json: false,
      publishTimeout: PUBLISH_TIMEOUT_MS,
      setup: (channel: ConfirmChannel) => assertTopology(channel),
    });
    this.publisher.on('error', (error) => {
      this.countError('channel_error');
      this.logger.error({ ...describeError(error) }, 'RabbitMQ publisher channel error');
    });
  }

  /** Соединение с брокером установлено. */
  isConnected(): boolean {
    return this.connection?.isConnected() ?? false;
  }

  /** Все зарегистрированные consumers подписаны на свои очереди. */
  isConsuming(): boolean {
    return (
      this.consumers.length > 0 && this.consumers.every((consumer) => consumer.active !== undefined)
    );
  }

  /** Ждёт готовности канала публикации (используют CLI-скрипты). */
  async waitForConnection(timeoutMs: number): Promise<void> {
    const publisher = this.requirePublisher();
    await withTimeout(publisher.waitForConnect(), timeoutMs, 'RabbitMQ connection timeout');
  }

  /**
   * Публикует сообщение и ждёт publisher confirm: промис разрешается,
   * только когда брокер принял сообщение (§8.2).
   */
  async publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options: Options.Publish,
  ): Promise<void> {
    try {
      await this.requirePublisher().publish(exchange, routingKey, content, {
        ...options,
        persistent: true,
        timeout: PUBLISH_TIMEOUT_MS,
      });
    } catch (error) {
      // Брокер не подтвердил публикацию (nack, таймаут, канал закрыт): вызывающий решает, что дальше.
      this.countError('publish_failed');
      throw error;
    }
  }

  /** Публикация события в основной exchange `bet.events`. */
  async publishEvent(routingKey: string, content: Buffer, options: Options.Publish): Promise<void> {
    await this.publish(BET_EVENTS_EXCHANGE, routingKey, content, options);
  }

  /**
   * Отправляет копию сообщения в очередь отложенного повтора с per-message TTL.
   * После истечения TTL брокер вернёт её в исходную очередь (§8.1).
   */
  async publishRetry(message: ConsumeMessage, retry: RetryPublication): Promise<void> {
    const headers: Record<string, unknown> = { ...(message.properties.headers ?? {}) };
    for (const header of BROKER_DEATH_HEADERS) {
      delete headers[header];
    }
    headers[HEADERS.retryAttempt] = retry.attempt;
    headers[HEADERS.lastErrorCode] = retry.errorCode;

    const properties = message.properties as AmqpMessageProperties;
    await this.publish(BET_EVENTS_RETRY_EXCHANGE, message.fields.routingKey, message.content, {
      contentType: properties.contentType,
      contentEncoding: properties.contentEncoding,
      messageId: properties.messageId,
      correlationId: properties.correlationId,
      type: properties.type,
      appId: properties.appId,
      timestamp: properties.timestamp,
      expiration: String(retry.delayMs),
      headers,
    });
  }

  /**
   * Подписка на очередь с manual acknowledgements и ограниченным prefetch.
   * Подписка восстанавливается при переподключении.
   */
  async consume(queue: string, handler: MessageHandler): Promise<void> {
    const connection = this.requireConnection();
    const registration: ConsumerRegistration = {
      queue,
      handler,
      wrapper: connection.createChannel({ name: `consumer:${queue}`, confirm: true, json: false }),
      setup: () => Promise.resolve(),
    };

    registration.setup = async (channel: ConfirmChannel) => {
      await assertTopology(channel);
      await channel.prefetch(this.config.rabbitmq.prefetch);
      const { consumerTag } = await channel.consume(
        queue,
        (message) => {
          if (message) {
            this.dispatch(registration, channel, message);
          }
        },
        { noAck: false },
      );
      registration.active = { channel, consumerTag };
      channel.once('close', () => {
        if (registration.active?.channel === channel) {
          registration.active = undefined;
        }
      });
      this.logger.info({ queue, prefetch: this.config.rabbitmq.prefetch }, 'Consumer subscribed');
    };

    registration.wrapper.on('error', (error) => {
      this.countError('channel_error');
      this.logger.error({ queue, ...describeError(error) }, 'RabbitMQ consumer channel error');
    });
    this.consumers.push(registration);
    await registration.wrapper.addSetup(registration.setup);
  }

  /**
   * Graceful shutdown, шаг 1: прекращаем приём новых сообщений и ждём
   * завершения уже начатой обработки (§8.2, §22.4). Неподтверждённые
   * сообщения брокер доставит повторно — это безопасно благодаря идемпотентности.
   */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.consumers.length === 0) {
      return; // Процесс только публикует (Producer, CLI-скрипты): останавливать нечего.
    }
    this.logger.info({ inFlight: this.inFlight.size }, 'Graceful shutdown: stopping consumers');
    for (const consumer of this.consumers) {
      await consumer.wrapper.removeSetup(consumer.setup).catch(() => undefined);
      const active = consumer.active;
      if (active) {
        await active.channel
          .cancel(active.consumerTag)
          .catch((error: unknown) =>
            this.logger.warn(
              { queue: consumer.queue, ...describeError(error) },
              'Failed to cancel consumer',
            ),
          );
        consumer.active = undefined;
      }
    }
    await this.drain(this.config.shutdownTimeoutMs);
    this.logger.info('Graceful shutdown: consumers stopped');
  }

  /** Graceful shutdown, шаг 2: закрываем каналы и соединение. */
  async onApplicationShutdown(): Promise<void> {
    for (const consumer of this.consumers) {
      await consumer.wrapper.close().catch(() => undefined);
    }
    await this.publisher?.close().catch(() => undefined);
    await this.connection?.close().catch(() => undefined);
    this.logger.info('RabbitMQ connection closed');
  }

  private dispatch(
    registration: ConsumerRegistration,
    channel: Channel,
    message: ConsumeMessage,
  ): void {
    if (this.stopping) {
      // Сообщение пришло после начала остановки: вернём его брокеру без обработки.
      safely(() => channel.nack(message, false, true));
      return;
    }

    const controls: MessageControls = {
      ack: () => this.settle(registration.queue, () => channel.ack(message)),
      reject: () => this.settle(registration.queue, () => channel.nack(message, false, false)),
      requeue: () => {
        void sleep(REQUEUE_DELAY_MS).then(() =>
          this.settle(registration.queue, () => channel.nack(message, false, true)),
        );
      },
    };

    const task = registration
      .handler(message, controls)
      .catch((error: unknown) => {
        // Обработчик сам решает судьбу сообщения; сюда попадают только ошибки программы.
        this.metrics?.unhandledErrors.inc({ source: 'consumer' });
        this.logger.error(
          { queue: registration.queue, ...describeError(error) },
          'Unhandled consumer error',
        );
        controls.requeue();
      })
      .finally(() => this.inFlight.delete(task));
    this.inFlight.add(task);
  }

  /** ACK/NACK закрытого канала невозможен: брокер сам доставит сообщение повторно. */
  private settle(queue: string, action: () => void): void {
    try {
      action();
    } catch (error) {
      this.countError('ack_failed');
      this.logger.warn(
        { queue, ...describeError(error) },
        'Channel closed before acknowledgement, message will be redelivered',
      );
    }
  }

  private async drain(timeoutMs: number): Promise<void> {
    if (this.inFlight.size === 0) {
      return;
    }
    this.logger.info({ inFlight: this.inFlight.size }, 'Waiting for in-flight messages');
    const finished = await withTimeout(
      Promise.allSettled([...this.inFlight]).then(() => true),
      timeoutMs,
      'drain timeout',
    ).catch(() => false);
    if (!finished) {
      this.logger.warn(
        { inFlight: this.inFlight.size },
        'Shutdown timeout reached with messages in flight',
      );
    }
  }

  private countError(kind: RabbitMQErrorKind): void {
    this.metrics?.rabbitmqErrors.inc({ kind });
  }

  private requireConnection(): AmqpConnectionManager {
    if (!this.connection) {
      throw new Error('RabbitMQ connection is not initialised');
    }
    return this.connection;
  }

  private requirePublisher(): ChannelWrapper {
    if (!this.publisher) {
      throw new Error('RabbitMQ publisher is not initialised');
    }
    return this.publisher;
  }
}

function safely(action: () => void): void {
  try {
    action();
  } catch {
    // Канал уже закрыт.
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
