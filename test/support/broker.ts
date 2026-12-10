import { type ChannelModel, type ConfirmChannel, connect, type Options } from 'amqplib';

import {
  ALL_DEAD_LETTER_QUEUES,
  BET_EVENTS_QUEUE,
  DEAD_LETTER_QUEUES,
  retryQueueNames,
} from '../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import { assertTopology } from '../../apps/api/src/infrastructure/rabbitmq/rabbitmq.topology';
import { eventually } from './wait';

export interface DeadLetter {
  /** DLQ, из которой взято сообщение: bet.settled.dlq или bet.rollback.dlq. */
  queue: string;
  body: string;
  routingKey: string;
  headers: Record<string, unknown>;
  messageId?: string;
  correlationId?: string;
}

/** Сообщение пачки BrokerProbe.publishMany. */
export interface ProbeMessage {
  exchange: string;
  routingKey: string;
  payload: unknown;
  options?: Options.Publish;
}

/** Тип события DLQ: `settled` — bet.settled.dlq, `rollback` — bet.rollback.dlq. */
export type DeadLetterKind = keyof typeof DEAD_LETTER_QUEUES;

/**
 * Задержки retry окружения тестов (RABBITMQ_RETRY_DELAYS_MS в .env.test): по ним называются
 * retry-очереди, которые объявляет и очищает проба. Без переменной — значение по умолчанию
 * конфигурации.
 */
export function testRetryDelaysMs(env: NodeJS.ProcessEnv = process.env): number[] {
  const value = (env.RABBITMQ_RETRY_DELAYS_MS ?? '5000,30000,120000').trim();
  if (!/^\d+(,\d+)*$/.test(value)) {
    throw new Error(`RABBITMQ_RETRY_DELAYS_MS is not a list of delays: "${value}"`);
  }
  return value.split(',').map((delay) => Number.parseInt(delay, 10));
}

/** Все очереди сервиса: основная, отложенного повтора (по задержкам) и обе DLQ. */
export function allQueues(retryDelaysMs: readonly number[] = testRetryDelaysMs()): string[] {
  return [BET_EVENTS_QUEUE, ...retryQueueNames(retryDelaysMs), ...ALL_DEAD_LETTER_QUEUES];
}

/** Все очереди с задержками retry окружения тестов. */
export const ALL_QUEUES: readonly string[] = allQueues();

/**
 * Отдельное соединение теста с тестовым RabbitMQ: очистка очередей между тестами
 * и чтение DLQ, у которых нет consumers.
 */
export class BrokerProbe {
  private constructor(
    private readonly connection: ChannelModel,
    private readonly channel: ConfirmChannel,
    readonly retryDelaysMs: readonly number[],
  ) {}

  /**
   * @param retryDelaysMs задержки retry, с которыми запущен сервис: проба объявляет ту же
   *   топологию — объявление очереди с другими аргументами брокер отклонил бы.
   */
  static async open(
    url = process.env.RABBITMQ_URL,
    retryDelaysMs: readonly number[] = testRetryDelaysMs(),
  ): Promise<BrokerProbe> {
    if (!url) {
      throw new Error('RABBITMQ_URL is not set');
    }
    const connection = await connect(url);
    const channel = await connection.createConfirmChannel();
    await assertTopology(channel, retryDelaysMs);
    return new BrokerProbe(connection, channel, retryDelaysMs);
  }

  /** Очереди отложенного повтора этого окружения. */
  get retryQueues(): string[] {
    return retryQueueNames(this.retryDelaysMs);
  }

  /**
   * Публикация в обход сервиса — в любой exchange, в том числе default (`''`, routing key —
   * имя очереди), — с подтверждением брокера. Так публикует сторонний producer.
   */
  async publish(
    exchange: string,
    routingKey: string,
    payload: unknown,
    options: Options.Publish = {},
  ): Promise<void> {
    await this.publishMany([{ exchange, routingKey, payload, options }]);
  }

  /**
   * Пачка публикаций подряд на одном канале и одно ожидание подтверждений в конце: сообщения
   * попадают в очередь быстрее, чем consumer их обрабатывает. Порядок сообщений одного канала
   * брокер сохраняет (AMQP 0-9-1), поэтому порядок в очереди — порядок списка.
   */
  async publishMany(messages: readonly ProbeMessage[]): Promise<void> {
    for (const { exchange, routingKey, payload, options } of messages) {
      const content = Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(JSON.stringify(payload), 'utf8');
      this.channel.publish(exchange, routingKey, content, {
        contentType: 'application/json',
        persistent: true,
        ...options,
      });
    }
    await this.channel.waitForConfirms();
  }

  /** Удаляет очередь: брокер отменяет подписки на неё (basic.cancel). */
  async deleteQueue(queue: string): Promise<void> {
    await this.channel.deleteQueue(queue);
  }

  async purgeAll(): Promise<void> {
    // Тест мог удалить очередь: топология объявляется заново, чтобы очистка не упала с 404.
    await assertTopology(this.channel, this.retryDelaysMs);
    for (const queue of allQueues(this.retryDelaysMs)) {
      await this.channel.purgeQueue(queue);
    }
  }

  async depth(queue: string): Promise<number> {
    return (await this.channel.checkQueue(queue)).messageCount;
  }

  /** Сообщений в DLQ: в обеих или в DLQ одного типа. */
  async deadLetterDepth(kind?: DeadLetterKind): Promise<number> {
    let total = 0;
    for (const queue of deadLetterQueues(kind)) {
      total += await this.depth(queue);
    }
    return total;
  }

  /** Сообщений во всех retry-очередях: ожидающие повтора копии. */
  async retryDepth(): Promise<number> {
    let total = 0;
    for (const queue of this.retryQueues) {
      total += await this.depth(queue);
    }
    return total;
  }

  /** Число consumers очереди с точки зрения брокера. */
  async consumers(queue: string): Promise<number> {
    return (await this.channel.checkQueue(queue)).consumerCount;
  }

  /**
   * Ждёт, пока в DLQ (обеих или одного типа) окажется `count` сообщений, и забирает их:
   * сначала bet.settled.dlq, затем bet.rollback.dlq, внутри очереди — по порядку.
   */
  async takeDeadLetters(
    count: number,
    timeoutMs = 15_000,
    kind?: DeadLetterKind,
  ): Promise<DeadLetter[]> {
    await eventually(
      async () => {
        const depth = await this.deadLetterDepth(kind);
        if (depth < count) {
          throw new Error(`DLQ has ${depth} of ${count} expected messages`);
        }
      },
      { timeoutMs },
    );
    const letters: DeadLetter[] = [];
    for (const queue of deadLetterQueues(kind)) {
      for (;;) {
        const message = await this.channel.get(queue, { noAck: true });
        if (!message) {
          break;
        }
        const properties = message.properties as { messageId?: string; correlationId?: string };
        letters.push({
          queue,
          body: message.content.toString('utf8'),
          routingKey: message.fields.routingKey,
          headers: message.properties.headers ?? {},
          messageId: properties.messageId,
          correlationId: properties.correlationId,
        });
      }
    }
    return letters;
  }

  async close(): Promise<void> {
    await this.channel.close().catch(() => undefined);
    await this.connection.close().catch(() => undefined);
  }
}

function deadLetterQueues(kind?: DeadLetterKind): readonly string[] {
  return kind === undefined ? ALL_DEAD_LETTER_QUEUES : [DEAD_LETTER_QUEUES[kind]];
}
