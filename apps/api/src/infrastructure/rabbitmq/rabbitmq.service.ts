import { randomUUID } from 'node:crypto';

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
import type { Channel, ConfirmChannel, ConsumeMessage, Message, Options } from 'amqplib';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { appConfig } from '../../config/configuration';
import { describeError, redactCredentials } from '../../common/utils/sanitize.util';
import { sleep } from '../../common/utils/sleep.util';
import {
  type ConsumerPauseReason,
  MetricsService,
  type RabbitMQErrorKind,
} from '../metrics/metrics.service';
import {
  BET_DEAD_LETTER_EXCHANGE,
  BET_EVENTS_EXCHANGE,
  BET_RETRY_EXCHANGE,
  BROKER_DEATH_HEADERS,
  DEAD_LETTER_ROUTING_KEYS,
  type EventRoutingKey,
  HEADERS,
  retryRoutingKey,
} from './rabbitmq.constants';
import { assertTopology } from './rabbitmq.topology';

/** Подтверждение сообщения в том канале, из которого оно получено. Повторный вызов игнорируется. */
export interface MessageControls {
  /** Успешная обработка (после COMMIT) или дубликат. */
  ack(): void;
  /**
   * Reject без requeue: брокер отправит сообщение в DLX очереди (bet.dlx) с исходным routing key.
   * Это fallback, если явная публикация в DLQ не удалась (§29.1).
   */
  reject(): void;
  /**
   * Вернуть сообщение в очередь. Только когда consumers уже на паузе (PostgreSQL или
   * публикация недоступны, DEC-037): без паузы это был бы горячий цикл (§21.10).
   */
  requeue(): void;
}

export type MessageHandler = (message: ConsumeMessage, controls: MessageControls) => Promise<void>;

/** Состояние подписок процесса: для readiness (§22.5). */
export type ConsumerState = 'active' | 'paused' | 'inactive';

interface ConsumerRegistration {
  queue: string;
  handler: MessageHandler;
  wrapper: ChannelWrapper;
  setup: (channel: ConfirmChannel) => Promise<void>;
  /** Текущий канал; пусто, пока канал не открыт. */
  channel?: ConfirmChannel;
  /** Активная подписка; пусто, пока подписки нет. */
  active?: { channel: Channel; consumerTag: string };
  /** Канал, на котором идёт подписка: защита от двойного consume. */
  subscribingOn?: Channel;
  /** Повторная подписка после отмены брокером. */
  resubscribeTimer?: NodeJS.Timeout;
  resubscribeAttempt: number;
}

export interface RetryPublication {
  /**
   * Routing key типа события (bet.settled | bet.rollback): копия получает его в заголовке CC,
   * и по истечении TTL брокер возвращает её в bet.events именно с этим ключом.
   */
  eventRoutingKey: EventRoutingKey;
  /** Номер повторной попытки (1 — первый повтор). */
  attempt: number;
  /** Задержка: определяет retry-очередь `bet.retry.<метка>.queue`. */
  delayMs: number;
  errorCode: string;
}

/** Метаданные отказа в заголовках копии, которая публикуется в DLQ (§29.3). */
export interface DeadLetterPublication {
  /** Тип события; неизвестный тип уходит в DLQ settlement как в карантин. */
  eventRoutingKey: EventRoutingKey | undefined;
  /** Routing key, с которым сообщение пришло (или исходный ключ retry-копии). */
  originalRoutingKey: string;
  errorCode: string;
  errorCategory: string;
  /** Номер попытки, на которой обработка окончательно не удалась (0 — первая доставка). */
  attempt: number;
  eventId?: string;
  correlationId?: string;
}

/** Свойства AMQP-сообщения, которые переносятся в копию (в amqplib они типизированы как any). */
interface AmqpMessageProperties {
  contentType?: string;
  contentEncoding?: string;
  messageId?: string;
  correlationId?: string;
  type?: string;
  appId?: string;
  timestamp?: number;
}

/** Брокер вернул публикацию с mandatory: нет очереди, привязанной к routing key (DEC-038). */
export class UnroutableMessageError extends Error {
  constructor(
    readonly exchange: string,
    readonly routingKey: string,
  ) {
    super(`Message to exchange "${exchange}" with routing key "${routingKey}" was not routed`);
    this.name = 'UnroutableMessageError';
  }
}

const HEARTBEAT_SECONDS = 15;
const RECONNECT_SECONDS = 2;
const PUBLISH_TIMEOUT_MS = 10_000;
const REQUEUE_DELAY_MS = 1_000;
const RESUBSCRIBE_BASE_DELAY_MS = 1_000;
const RESUBSCRIBE_MAX_DELAY_MS = 30_000;

/**
 * Заголовки, которые не переносятся в повторную публикацию: брокер или publish() ставят их сами,
 * а CC/BCC добавили бы копии лишний routing key (CC ставит только публикация для retry).
 */
const REPUBLISH_DROPPED_HEADERS: readonly string[] = [
  ...BROKER_DEATH_HEADERS,
  HEADERS.publishId,
  HEADERS.cc,
  'BCC',
];

/**
 * Подключение к RabbitMQ: каналы, топология, публикация с publisher confirms и mandatory,
 * consumers с ручным подтверждением и ограниченным prefetch (§8.2),
 * пауза consumers по запросу (DEC-037), корректное закрытие при остановке.
 *
 * Соединение восстанавливается автоматически; при каждом переподключении
 * заново объявляется топология и возобновляются подписки. Подписку, отменённую
 * брокером (например, очередь удалена), сервис восстанавливает сам (DEC-039).
 */
@Injectable()
export class RabbitMQService implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown {
  private connection?: AmqpConnectionManager;
  private publisher?: ChannelWrapper;
  private readonly consumers: ConsumerRegistration[] = [];
  private readonly inFlight = new Set<Promise<void>>();
  private readonly pauseReasons = new Set<ConsumerPauseReason>();
  /** publishId публикаций, которые брокер вернул как немаршрутизируемые. */
  private readonly returned = new Set<string>();
  private blocked = false;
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
    connection.on('connect', () => {
      this.blocked = false;
      this.logger.info('RabbitMQ connection established');
    });
    connection.on('disconnect', ({ err }) => {
      this.countError('connection_lost');
      this.logger.warn({ ...describeError(err) }, 'RabbitMQ connection lost, reconnecting');
    });
    connection.on('connectFailed', ({ err }) => {
      this.countError('connect_failed');
      this.logger.warn({ ...describeError(err) }, 'RabbitMQ connection attempt failed');
    });
    connection.on('blocked', ({ reason }) => {
      this.blocked = true;
      this.logger.warn(
        { reason: redactCredentials(String(reason)) },
        'RabbitMQ connection blocked by broker',
      );
    });
    connection.on('unblocked', () => {
      this.blocked = false;
      this.logger.info('RabbitMQ connection unblocked');
    });

    this.connection = connection;
    this.publisher = connection.createChannel({
      name: 'publisher',
      confirm: true,
      json: false,
      publishTimeout: PUBLISH_TIMEOUT_MS,
      setup: async (channel: ConfirmChannel) => {
        // basic.return приходит раньше подтверждения той же публикации: к моменту
        // разрешения publish() возврат уже записан (DEC-038).
        channel.on('return', (message: Message) => this.onReturned(message));
        await assertTopology(channel, this.config.rabbitmq.retryDelaysMs);
      },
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

  /** Подписки активны, на паузе по запросу или (хотя бы одна) потеряны. */
  consumerState(): ConsumerState {
    if (this.pauseReasons.size > 0) {
      return 'paused';
    }
    return this.isConsuming() ? 'active' : 'inactive';
  }

  /** Причины текущей паузы consumers. */
  pausedFor(): ConsumerPauseReason[] {
    return [...this.pauseReasons];
  }

  /** Ждёт готовности канала публикации (используют CLI-скрипты). */
  async waitForConnection(timeoutMs: number): Promise<void> {
    const publisher = this.requirePublisher();
    await withTimeout(publisher.waitForConnect(), timeoutMs, 'RabbitMQ connection timeout');
  }

  /**
   * Публикует сообщение и ждёт publisher confirm: промис разрешается, только когда брокер
   * принял сообщение (§8.2) и доставил его хотя бы в одну очередь. Немаршрутизируемая
   * публикация (mandatory) — ошибка UnroutableMessageError, а не тихая потеря (DEC-038).
   */
  async publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options: Options.Publish,
  ): Promise<void> {
    // Ошибка программы (сервис не инициализирован), а не сбой брокера: не publish_failed.
    const publisher = this.requirePublisher();
    const publishId = randomUUID();
    try {
      await publisher.publish(exchange, routingKey, content, {
        ...options,
        headers: {
          ...(options.headers as Record<string, unknown>),
          [HEADERS.publishId]: publishId,
        },
        mandatory: true,
        persistent: true,
        timeout: PUBLISH_TIMEOUT_MS,
      });
    } catch (error) {
      // Брокер не подтвердил публикацию (nack, таймаут, канал закрыт): вызывающий решает, что дальше.
      this.returned.delete(publishId);
      this.countError('publish_failed');
      throw error;
    }
    if (this.returned.delete(publishId)) {
      this.countError('publish_unroutable');
      throw new UnroutableMessageError(exchange, routingKey);
    }
  }

  /** Публикация события в основной exchange `bet.events`. */
  async publishEvent(routingKey: string, content: Buffer, options: Options.Publish): Promise<void> {
    await this.publish(BET_EVENTS_EXCHANGE, routingKey, content, options);
  }

  /**
   * Отправляет копию сообщения в retry-очередь задержки (§29.1): exchange bet.retry, routing key
   * `retry.<метка>`. TTL задаёт сама очередь; по его истечении брокер возвращает копию в
   * bet.events со всеми исходными routing keys, и ключ типа события из заголовка CC приводит
   * её обратно в bet.events.queue. Исходный ключ дублируется в x-original-routing-key: consumer
   * доверяет ему, только если x-death показывает возврат из нашей retry-очереди.
   */
  async publishRetry(message: ConsumeMessage, retry: RetryPublication): Promise<void> {
    const headers = republishedHeaders(message);
    headers[HEADERS.retryAttempt] = retry.attempt;
    headers[HEADERS.lastErrorCode] = retry.errorCode;
    headers[HEADERS.lastErrorAt] = new Date().toISOString();
    headers[HEADERS.originalRoutingKey] = retry.eventRoutingKey;
    headers[HEADERS.cc] = [retry.eventRoutingKey];

    await this.publish(BET_RETRY_EXCHANGE, retryRoutingKey(retry.delayMs), message.content, {
      ...republishedProperties(message),
      headers,
    });
  }

  /**
   * Явная публикация копии в DLQ (§29.1, §29.3): exchange bet.dlx, routing key `failed.<тип>`,
   * метаданные отказа в заголовках, publisher confirm. Промис разрешается, только когда брокер
   * подтвердил копию; иначе вызывающий отклоняет оригинал без requeue (fallback через DLX).
   */
  async publishDeadLetter(message: ConsumeMessage, letter: DeadLetterPublication): Promise<void> {
    const headers = republishedHeaders(message);
    headers[HEADERS.errorCode] = letter.errorCode;
    headers[HEADERS.errorCategory] = letter.errorCategory;
    headers[HEADERS.retryAttempt] = letter.attempt;
    headers[HEADERS.failedAt] = new Date().toISOString();
    headers[HEADERS.originalRoutingKey] = letter.eventRoutingKey ?? letter.originalRoutingKey;
    if (letter.eventId !== undefined) {
      headers[HEADERS.eventId] = letter.eventId;
    }
    if (letter.correlationId !== undefined) {
      headers[HEADERS.correlationId] = letter.correlationId;
    }

    // Тип не определён (например, сообщение опубликовано в очередь в обход bet.events) —
    // копия всё равно не теряется: уходит в DLQ settlement с кодом ошибки.
    const routingKey = DEAD_LETTER_ROUTING_KEYS[letter.eventRoutingKey ?? 'bet.settled'];
    await this.publish(BET_DEAD_LETTER_EXCHANGE, routingKey, message.content, {
      ...republishedProperties(message),
      headers,
    });
  }

  /**
   * Отдельный канал amqplib для служебных операций (чтение DLQ командой dlq:redrive),
   * закрывает вызывающий код. Не ChannelWrapper: delivery tag действителен только в канале,
   * где сообщение получено, а обёртка после обрыва подменила бы канал новым — ack старого
   * тега закрыл бы его, а без канала ack молча ничего не делает. На закрытом канале операции
   * завершаются ошибкой, а неподтверждённые сообщения брокер сам возвращает в очередь.
   */
  async openChannel(timeoutMs: number): Promise<ConfirmChannel> {
    await this.waitForConnection(timeoutMs);
    const connection = this.requireConnection().connection;
    if (!connection) {
      throw new Error('RabbitMQ connection is not established');
    }
    const channel = await withTimeout(
      connection.createConfirmChannel(),
      timeoutMs,
      'RabbitMQ channel open timeout',
    );
    // Без обработчика ошибка канала (например, PRECONDITION_FAILED) завершила бы процесс.
    channel.on('error', (error: unknown) => {
      this.countError('channel_error');
      this.logger.error({ ...describeError(error) }, 'RabbitMQ service channel error');
    });
    try {
      await withTimeout(
        assertTopology(channel, this.config.rabbitmq.retryDelaysMs),
        timeoutMs,
        'RabbitMQ topology check timeout',
      );
    } catch (error) {
      await channel.close().catch(() => undefined);
      throw error;
    }
    return channel;
  }

  /**
   * Публикация снова возможна: соединение и канал открыты, брокер не блокирует
   * публикацию, топология на месте (заново объявляется: удалённая очередь или привязка
   * восстанавливаются). Используется перед снятием паузы 'publisher' (DEC-037).
   */
  async checkPublisher(timeoutMs: number): Promise<void> {
    const publisher = this.requirePublisher();
    await withTimeout(publisher.waitForConnect(), timeoutMs, 'RabbitMQ publisher is not connected');
    if (this.blocked) {
      throw new Error('RabbitMQ connection is blocked by the broker');
    }
    const channel = this.consumers.find((consumer) => consumer.channel)?.channel;
    if (channel) {
      await withTimeout(
        assertTopology(channel, this.config.rabbitmq.retryDelaysMs),
        timeoutMs,
        'RabbitMQ topology check timeout',
      );
    }
  }

  /**
   * Подписка на очередь с manual acknowledgements и ограниченным prefetch.
   * Подписка восстанавливается при переподключении и после отмены брокером.
   */
  async consume(queue: string, handler: MessageHandler): Promise<void> {
    const connection = this.requireConnection();
    const registration: ConsumerRegistration = {
      queue,
      handler,
      wrapper: connection.createChannel({ name: `consumer:${queue}`, confirm: true, json: false }),
      setup: (channel) => this.setupConsumer(registration, channel),
      resubscribeAttempt: 0,
    };

    registration.wrapper.on('error', (error) => {
      this.countError('channel_error');
      this.logger.error({ queue, ...describeError(error) }, 'RabbitMQ consumer channel error');
    });
    this.consumers.push(registration);
    await registration.wrapper.addSetup(registration.setup);
  }

  /**
   * Останавливает приём новых сообщений всеми consumers (basic.cancel). Сообщения, уже
   * полученные процессом, обрабатываются как обычно. Пауза снимается, когда сняты все причины.
   */
  async pauseConsuming(reason: ConsumerPauseReason): Promise<void> {
    if (this.pauseReasons.has(reason)) {
      return;
    }
    this.pauseReasons.add(reason);
    this.metrics?.consumersPaused.set({ reason }, 1);
    this.logger.warn({ reason, reasons: [...this.pauseReasons] }, 'Consumers paused');
    await Promise.all(this.consumers.map((consumer) => this.unsubscribe(consumer)));
  }

  /** Снимает причину паузы; когда причин не осталось, consumers снова подписываются. */
  async resumeConsuming(reason: ConsumerPauseReason): Promise<void> {
    if (!this.pauseReasons.delete(reason)) {
      return;
    }
    this.metrics?.consumersPaused.set({ reason }, 0);
    if (this.pauseReasons.size > 0 || this.stopping) {
      return;
    }
    this.logger.info({ reason }, 'Consumers resumed');
    await Promise.all(
      this.consumers.map((consumer) =>
        this.subscribe(consumer).catch((error: unknown) => {
          this.logger.warn(
            { queue: consumer.queue, ...describeError(error) },
            'Failed to resume consumer, retrying',
          );
          this.scheduleResubscribe(consumer);
        }),
      ),
    );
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
      clearTimeout(consumer.resubscribeTimer);
      consumer.resubscribeTimer = undefined;
      await consumer.wrapper.removeSetup(consumer.setup).catch(() => undefined);
      await this.unsubscribe(consumer);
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

  /**
   * Каждый новый канал consumer'а (первый и после переподключения): топология, prefetch
   * и подписка — если нет паузы и не идёт остановка.
   */
  private async setupConsumer(
    registration: ConsumerRegistration,
    channel: ConfirmChannel,
  ): Promise<void> {
    registration.channel = channel;
    registration.active = undefined;
    channel.once('close', () => {
      // Закрытие старого канала может прийти уже после открытия нового: его не трогаем.
      if (registration.channel === channel) {
        registration.channel = undefined;
        registration.active = undefined;
      }
    });
    await assertTopology(channel, this.config.rabbitmq.retryDelaysMs);
    await channel.prefetch(this.config.rabbitmq.prefetch);
    await this.subscribe(registration);
  }

  /** Подписывается на текущем канале, если подписки нет, нет паузы и не идёт остановка. */
  private async subscribe(registration: ConsumerRegistration): Promise<void> {
    const channel = registration.channel;
    if (
      !channel ||
      this.stopping ||
      this.pauseReasons.size > 0 ||
      registration.active?.channel === channel ||
      registration.subscribingOn === channel
    ) {
      return;
    }
    registration.subscribingOn = channel;
    try {
      const tag: { value?: string } = {};
      const { consumerTag } = await channel.consume(
        registration.queue,
        (message) => {
          if (message === null) {
            this.onCancelledByBroker(registration, tag.value);
            return;
          }
          this.dispatch(registration, channel, message);
        },
        { noAck: false },
      );
      tag.value = consumerTag;
      registration.active = { channel, consumerTag };
      registration.resubscribeAttempt = 0;
      this.logger.info(
        { queue: registration.queue, prefetch: this.config.rabbitmq.prefetch },
        'Consumer subscribed',
      );
    } finally {
      if (registration.subscribingOn === channel) {
        registration.subscribingOn = undefined;
      }
    }
    // Пауза или остановка начались, пока шла подписка: сразу отменяем её.
    if (this.stopping || this.pauseReasons.size > 0) {
      await this.unsubscribe(registration);
    }
  }

  private async unsubscribe(registration: ConsumerRegistration): Promise<void> {
    const active = registration.active;
    if (!active) {
      return;
    }
    registration.active = undefined;
    await active.channel
      .cancel(active.consumerTag)
      .catch((error: unknown) =>
        this.logger.warn(
          { queue: registration.queue, ...describeError(error) },
          'Failed to cancel consumer',
        ),
      );
  }

  /**
   * Брокер отменил подписку (basic.cancel): очередь удалена или недоступна.
   * Без этой обработки процесс считал бы себя подписанным и не получал сообщений (DEC-039).
   */
  private onCancelledByBroker(registration: ConsumerRegistration, consumerTag?: string): void {
    if (registration.active && registration.active.consumerTag !== consumerTag) {
      return; // Отмена старой подписки, уже заменённой новой.
    }
    registration.active = undefined;
    this.countError('consumer_cancelled');
    this.logger.warn(
      { queue: registration.queue },
      'Consumer cancelled by the broker, resubscribing',
    );
    this.scheduleResubscribe(registration);
  }

  /**
   * Повторная подписка с экспоненциальной задержкой: топология объявляется заново
   * (удалённая очередь создаётся), затем consumer подписывается. Если канал закрыт,
   * подписку восстановит setup при переоткрытии канала.
   */
  private scheduleResubscribe(registration: ConsumerRegistration): void {
    if (this.stopping || registration.resubscribeTimer) {
      return;
    }
    const delayMs = Math.min(
      RESUBSCRIBE_MAX_DELAY_MS,
      RESUBSCRIBE_BASE_DELAY_MS * 2 ** registration.resubscribeAttempt,
    );
    registration.resubscribeAttempt += 1;
    registration.resubscribeTimer = setTimeout(() => {
      registration.resubscribeTimer = undefined;
      void this.resubscribe(registration);
    }, delayMs);
    registration.resubscribeTimer.unref();
  }

  private async resubscribe(registration: ConsumerRegistration): Promise<void> {
    const channel = registration.channel;
    if (!channel || this.stopping || this.pauseReasons.size > 0 || registration.active) {
      return;
    }
    try {
      await assertTopology(channel, this.config.rabbitmq.retryDelaysMs);
      await this.subscribe(registration);
    } catch (error) {
      this.logger.warn(
        { queue: registration.queue, ...describeError(error) },
        'Failed to resubscribe consumer, retrying',
      );
      this.scheduleResubscribe(registration);
    }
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

    // Каждое сообщение подтверждается ровно один раз: повторный ack/nack того же
    // delivery tag брокер считает ошибкой протокола и закрывает канал.
    let settled = false;
    // Отложенный возврат в очередь: обработка считается завершённой, когда NACK отправлен.
    let pendingRequeue: Promise<void> | undefined;
    const once = (action: () => void): void => {
      if (!settled) {
        settled = true;
        action();
      }
    };
    const queue = registration.queue;
    const controls: MessageControls = {
      ack: () => once(() => this.settle(queue, () => channel.ack(message))),
      reject: () => once(() => this.settle(queue, () => channel.nack(message, false, false))),
      requeue: () =>
        once(() => {
          // Задержка — защита от быстрого цикла, если пауза почему-то не остановила доставку.
          // Во время остановки ждать незачем: новых доставок процесс уже не получит.
          pendingRequeue = sleep(this.stopping ? 0 : REQUEUE_DELAY_MS).then(() =>
            this.settle(queue, () => channel.nack(message, false, true)),
          );
        }),
    };

    const task = registration
      .handler(message, controls)
      .then(() => {
        if (!settled) {
          this.metrics?.unhandledErrors.inc({ source: 'consumer' });
          this.logger.error(
            { queue },
            'Consumer finished without settling the message, sent to DLQ',
          );
          controls.reject();
        }
      })
      .catch((error: unknown) => {
        // Обработчик сам решает судьбу сообщения; сюда попадают только ошибки программы.
        // Сообщение уходит в DLQ (через DLX очереди), а не обратно в очередь: иначе ошибка
        // повторялась бы бесконечно (§21.10). Из DLQ его можно вернуть командой dlq:redrive.
        this.metrics?.unhandledErrors.inc({ source: 'consumer' });
        this.logger.error(
          { queue, ...describeError(error) },
          'Unhandled consumer error, message sent to DLQ',
        );
        controls.reject();
      })
      .then(() => pendingRequeue)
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

  private onReturned(message: Message): void {
    const publishId: unknown = message.properties.headers?.[HEADERS.publishId];
    if (typeof publishId === 'string') {
      this.returned.add(publishId);
    }
    this.logger.warn(
      {
        exchange: message.fields.exchange,
        routingKey: message.fields.routingKey,
        replyCode: (message.fields as { replyCode?: number }).replyCode,
      },
      'Message returned by the broker: no queue is bound to the routing key',
    );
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

/** Заголовки сообщения для повторной публикации: без служебных заголовков брокера и publish(). */
export function republishedHeaders(message: Message): Record<string, unknown> {
  const headers: Record<string, unknown> = { ...(message.properties.headers ?? {}) };
  for (const header of REPUBLISH_DROPPED_HEADERS) {
    delete headers[header];
  }
  return headers;
}

/** Свойства сообщения, которые сохраняются при повторной публикации. */
export function republishedProperties(message: Message): Options.Publish {
  const properties = message.properties as AmqpMessageProperties;
  return {
    contentType: properties.contentType,
    contentEncoding: properties.contentEncoding,
    messageId: properties.messageId,
    correlationId: properties.correlationId,
    type: properties.type,
    appId: properties.appId,
    timestamp: properties.timestamp,
  };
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
