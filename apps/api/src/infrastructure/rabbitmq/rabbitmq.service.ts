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
import {
  assertTopology,
  RABBITMQ_TOPOLOGY_MODE,
  type TopologyMode,
  TopologyNotDeclaredError,
  verifyTopology,
} from './rabbitmq.topology';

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
  /** Последнее сообщение в цепочке обработки: следующее начинается после его завершения. */
  serial?: Promise<void>;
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
/** Пассивная проверка топологии (режим verify): не дольше. */
const TOPOLOGY_CHECK_TIMEOUT_MS = 2_000;
/** Сколько действует результат проверки для readiness: её опрашивают Docker и Prometheus. */
const TOPOLOGY_CHECK_TTL_MS = 5_000;
/** Интервал проверок, пока Worker не объявил топологию (публикации ждут её). */
const TOPOLOGY_WAIT_INTERVAL_MS = 1_000;

/** Результат пассивной проверки топологии (режим verify). */
type TopologyState = 'ok' | 'missing' | 'failed';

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
 * Режим топологии задаёт процесс (RabbitMQModule.forWorker() / forApi() / forCli(), §31.4):
 * - declare (Worker) — при каждом (пере)подключении канала топология объявляется заново,
 *   подписки возобновляются; подписку, отменённую брокером (например, очередь удалена),
 *   сервис восстанавливает сам (DEC-039). Подписываться на очереди может только этот режим;
 * - verify (API, CLI) — у пользователя RabbitMQ нет права configure: топология только
 *   проверяется пассивно на отдельном канале. Канал публикации не отправляет сообщения,
 *   пока топологии нет: публикация в несуществующий exchange закрыла бы его ошибкой 404,
 *   и до переподключения он бы не восстановился. Публикации ждут (не дольше своего
 *   таймаута), readiness API сообщает «не готов», причина — в логе.
 *
 * Соединение восстанавливается автоматически.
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
  /** Последняя пассивная проверка топологии; пусто — не проверялась на этом соединении. */
  private topologyChecked?: { at: number; state: TopologyState; reason?: string };
  /** Идущая проверка: одновременные вызовы ждут её, а не открывают свои каналы. */
  private topologyChecking?: Promise<boolean>;
  /** Состояние топологии, о котором уже написано в лог: пишем только смену. */
  private topologyLogged?: TopologyState;

  constructor(
    @Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(RabbitMQService.name) private readonly logger: PinoLogger,
    @Inject(RABBITMQ_TOPOLOGY_MODE) private readonly topologyMode: TopologyMode,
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
      // Новое соединение может прийти к брокеру с другим состоянием (например, после рестарта).
      this.topologyChecked = undefined;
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
        if (this.topologyMode === 'declare') {
          await assertTopology(channel, this.config.rabbitmq.retryDelaysMs);
        } else {
          // Пока setup не завершён, обёртка не отправляет публикации: они ждут топологию.
          await this.waitForTopology(channel);
        }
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

  /** Режим топологии процесса: declare (Worker) или verify (API, CLI). */
  get topology(): TopologyMode {
    return this.topologyMode;
  }

  /**
   * Ждёт готовности канала публикации (используют CLI-скрипты). В режиме verify канал готов,
   * когда топология объявлена: иначе ошибка с причиной (её объявляет Worker).
   */
  async waitForConnection(timeoutMs: number): Promise<void> {
    const publisher = this.requirePublisher();
    try {
      await withTimeout(publisher.waitForConnect(), timeoutMs, 'RabbitMQ connection timeout');
    } catch (error) {
      throw this.topologyErrorOr(error);
    }
  }

  /**
   * Топология на месте: пассивная проверка на временном канале (readiness API, §22.5).
   * Результат действует TOPOLOGY_CHECK_TTL_MS: readiness опрашивают Docker и Prometheus, а
   * одновременные вызовы ждут одну проверку. Смена состояния пишется в лог вместе с причиной.
   */
  async topologyReady(timeoutMs = TOPOLOGY_CHECK_TIMEOUT_MS): Promise<boolean> {
    if (!this.isConnected()) {
      return false;
    }
    const checked = this.topologyChecked;
    if (checked && Date.now() - checked.at < TOPOLOGY_CHECK_TTL_MS) {
      return checked.state === 'ok';
    }
    this.topologyChecking ??= this.checkTopology(timeoutMs).finally(() => {
      this.topologyChecking = undefined;
    });
    return this.topologyChecking;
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
      throw this.topologyErrorOr(error);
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
        this.topologyMode === 'declare'
          ? assertTopology(channel, this.config.rabbitmq.retryDelaysMs)
          : verifyTopology(channel),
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
   * публикацию, топология на месте (Worker объявляет её заново: удалённая очередь или
   * привязка восстанавливаются). Используется перед снятием паузы 'publisher' (DEC-037).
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
    if (this.topologyMode !== 'declare') {
      // Сообщения потребляет только Worker (§4.1): у пользователей API и CLI нет права
      // configure на очереди, а у API — и права read.
      throw new Error('Only the Worker consumes messages: use RabbitMQModule.forWorker()');
    }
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

    // Сообщения одной подписки обрабатываются строго по одному в порядке доставки (§27.5),
    // даже если брокер передал больше одного неподтверждённого сообщения (например, при
    // повторной доставке после переподключения): следующее ждёт завершения предыдущего.
    // Без предыдущего обработчик запускается сразу, как и раньше.
    const start = (): Promise<void> => {
      if (this.stopping) {
        // Остановка началась, пока сообщение ждало своей очереди: возвращаем его брокеру.
        once(() => this.settle(queue, () => channel.nack(message, false, true)));
        return Promise.resolve();
      }
      return registration.handler(message, controls);
    };
    const previous = registration.serial;
    const task = (previous ? previous.then(start) : start())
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
      .finally(() => {
        this.inFlight.delete(task);
        if (registration.serial === task) {
          registration.serial = undefined;
        }
      });
    registration.serial = task;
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

  /**
   * Режим verify: ждёт, пока Worker объявит топологию, — проверка раз в секунду на отдельном
   * канале. Прекращается с закрытием канала публикации (переподключение, остановка).
   */
  private async waitForTopology(channel: Channel): Promise<void> {
    let closed = false;
    channel.once('close', () => {
      closed = true;
    });
    while (!closed && !this.stopping) {
      // Свежая проверка, а не результат readiness: канал не должен ждать лишние секунды.
      this.topologyChecked = undefined;
      if (await this.topologyReady()) {
        return;
      }
      await sleep(TOPOLOGY_WAIT_INTERVAL_MS);
    }
  }

  private async checkTopology(timeoutMs: number): Promise<boolean> {
    let state: TopologyState = 'ok';
    let reason: string | undefined;
    try {
      await this.verifyOnServiceChannel(timeoutMs);
    } catch (error) {
      // missing — топологии нет (её объявит Worker); failed — проверка не прошла по другой
      // причине: нет прав (ACCESS_REFUSED), канал или соединение закрыты, таймаут.
      state = error instanceof TopologyNotDeclaredError ? 'missing' : 'failed';
      reason =
        error instanceof TopologyNotDeclaredError
          ? error.reason
          : describeError(error).errorMessage;
    }
    this.topologyChecked = { at: Date.now(), state, reason };
    if (this.topologyLogged !== state) {
      this.topologyLogged = state;
      if (state === 'ok') {
        this.logger.info('RabbitMQ topology is in place');
      } else if (state === 'missing') {
        this.logger.warn(
          { reason, mode: this.topologyMode },
          'RabbitMQ topology is not declared yet: the Worker declares it; ' +
            'not ready and not publishing until then',
        );
      } else {
        this.logger.warn(
          { reason, mode: this.topologyMode },
          'RabbitMQ topology check failed: not ready and not publishing until it passes',
        );
      }
    }
    return state === 'ok';
  }

  /** Пассивная проверка на временном канале: ошибка 404 закрывает только его. */
  private async verifyOnServiceChannel(timeoutMs: number): Promise<void> {
    const connection = this.requireConnection().connection;
    if (!connection) {
      throw new Error('RabbitMQ connection is not established');
    }
    const channel = await withTimeout(
      connection.createChannel(),
      timeoutMs,
      'RabbitMQ channel open timeout',
    );
    // Ошибка канала здесь — ожидаемый ответ проверки (её же получает verifyTopology):
    // без обработчика событие 'error' завершило бы процесс.
    channel.on('error', () => undefined);
    try {
      await withTimeout(verifyTopology(channel), timeoutMs, 'RabbitMQ topology check timeout');
    } finally {
      await channel.close().catch(() => undefined);
    }
  }

  /** Публикация не удалась, пока проверка топологии не проходит: причина важнее таймаута. */
  private topologyErrorOr(error: unknown): unknown {
    const checked = this.topologyChecked;
    if (this.topologyMode !== 'verify' || !checked || checked.state === 'ok') {
      return error;
    }
    const reason = checked.reason ?? 'unknown reason';
    return checked.state === 'missing'
      ? new TopologyNotDeclaredError(reason)
      : new Error(`RabbitMQ topology check failed (${reason})`);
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
