import { type ChannelModel, type ConfirmChannel, connect, type Options } from 'amqplib';

import {
  BET_EVENTS_DEAD_LETTER_QUEUE,
  QUEUES,
} from '../../src/infrastructure/rabbitmq/rabbitmq.constants';
import { assertTopology } from '../../src/infrastructure/rabbitmq/rabbitmq.topology';
import { eventually } from './wait';

export interface DeadLetter {
  body: string;
  routingKey: string;
  headers: Record<string, unknown>;
  messageId?: string;
  correlationId?: string;
}

/** Все очереди сервиса: основные, отложенного повтора и DLQ. */
export const ALL_QUEUES = [
  QUEUES.settled,
  QUEUES.rollback,
  QUEUES.settledRetry,
  QUEUES.rollbackRetry,
  BET_EVENTS_DEAD_LETTER_QUEUE,
] as const;

/**
 * Отдельное соединение теста с тестовым RabbitMQ: очистка очередей между тестами
 * и чтение DLQ, у которой нет consumers.
 */
export class BrokerProbe {
  private constructor(
    private readonly connection: ChannelModel,
    private readonly channel: ConfirmChannel,
  ) {}

  static async open(url = process.env.RABBITMQ_URL): Promise<BrokerProbe> {
    if (!url) {
      throw new Error('RABBITMQ_URL is not set');
    }
    const connection = await connect(url);
    const channel = await connection.createConfirmChannel();
    await assertTopology(channel);
    return new BrokerProbe(connection, channel);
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
    const content = Buffer.isBuffer(payload)
      ? payload
      : Buffer.from(JSON.stringify(payload), 'utf8');
    this.channel.publish(exchange, routingKey, content, {
      contentType: 'application/json',
      persistent: true,
      ...options,
    });
    await this.channel.waitForConfirms();
  }

  /** Удаляет очередь: брокер отменяет подписки на неё (basic.cancel). */
  async deleteQueue(queue: string): Promise<void> {
    await this.channel.deleteQueue(queue);
  }

  async purgeAll(): Promise<void> {
    // Тест мог удалить очередь: топология объявляется заново, чтобы очистка не упала с 404.
    await assertTopology(this.channel);
    for (const queue of ALL_QUEUES) {
      await this.channel.purgeQueue(queue);
    }
  }

  async depth(queue: string): Promise<number> {
    return (await this.channel.checkQueue(queue)).messageCount;
  }

  /** Число consumers очереди с точки зрения брокера. */
  async consumers(queue: string): Promise<number> {
    return (await this.channel.checkQueue(queue)).consumerCount;
  }

  /** Ждёт, пока в DLQ окажется `count` сообщений, и забирает их. */
  async takeDeadLetters(count: number, timeoutMs = 15_000): Promise<DeadLetter[]> {
    await eventually(
      async () => {
        const depth = await this.depth(BET_EVENTS_DEAD_LETTER_QUEUE);
        if (depth < count) {
          throw new Error(`DLQ has ${depth} of ${count} expected messages`);
        }
      },
      { timeoutMs },
    );
    const letters: DeadLetter[] = [];
    for (;;) {
      const message = await this.channel.get(BET_EVENTS_DEAD_LETTER_QUEUE, { noAck: true });
      if (!message) {
        return letters;
      }
      const properties = message.properties as { messageId?: string; correlationId?: string };
      letters.push({
        body: message.content.toString('utf8'),
        routingKey: message.fields.routingKey,
        headers: message.properties.headers ?? {},
        messageId: properties.messageId,
        correlationId: properties.correlationId,
      });
    }
  }

  async close(): Promise<void> {
    await this.channel.close().catch(() => undefined);
    await this.connection.close().catch(() => undefined);
  }
}
