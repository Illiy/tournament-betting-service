import { Injectable } from '@nestjs/common';
import type { ConfirmChannel, GetMessage, Message } from 'amqplib';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { describeError } from '../../common/utils/sanitize.util';
import {
  BET_EVENTS_DEAD_LETTER_QUEUE,
  HEADERS,
  ROUTING_KEY_BY_QUEUE,
} from '../../infrastructure/rabbitmq/rabbitmq.constants';
import {
  RabbitMQService,
  republishedHeaders,
  republishedProperties,
} from '../../infrastructure/rabbitmq/rabbitmq.service';

export interface RedriveOptions {
  /** Сколько подходящих сообщений вернуть (или показать в dry-run), не больше. */
  limit: number;
  /** Сколько сообщений DLQ просмотреть, не больше: защита от удержания всей очереди. */
  scanLimit: number;
  /** Только сообщения, отклонённые из этой очереди. */
  queue?: string;
  /** Только сообщения с этим кодом последней ошибки (заголовок x-last-error-code). */
  errorCode?: string;
  /** Ничего не возвращать: только показать, что было бы возвращено. */
  dryRun: boolean;
}

/** Одно сообщение DLQ в отчёте: только служебные поля, без payload. */
export interface RedriveItem {
  messageId?: string;
  queue?: string;
  routingKey?: string;
  lastErrorCode?: string;
  retryAttempt?: number;
  redriveCount: number;
  action: 'redriven' | 'would_redrive' | 'skipped' | 'unknown_origin';
}

export interface RedriveReport {
  dryRun: boolean;
  /** Сколько сообщений прочитано из DLQ. */
  scanned: number;
  /** Сколько возвращено в исходную очередь. */
  redriven: number;
  /** Подошли под фильтры, но не возвращены (dry-run). */
  wouldRedrive: number;
  /** Не подошли под фильтры: остались в DLQ. */
  skipped: number;
  /** Исходная очередь неизвестна: остались в DLQ. */
  unknownOrigin: number;
  items: RedriveItem[];
}

const CONNECTION_TIMEOUT_MS = 10_000;

/**
 * Возврат событий из DLQ в их исходные очереди: команда `npm run dlq:redrive` (DEC-041).
 *
 * Нужна после устранения причины — например, исправлена ошибка программы или конфигурация
 * курсов. Каждое сообщение читается с ручным подтверждением, публикуется в `bet.events`
 * с routing key исходной очереди и только после publisher confirm удаляется из DLQ.
 * Счётчик retry сбрасывается, `x-redrive-count` увеличивается. Повторно обработанное
 * событие безопасно благодаря идемпотентности: уже применённое станет дубликатом.
 *
 * Сообщения, которые не подошли под фильтры или не возвращены (dry-run), остаются в DLQ.
 */
@Injectable()
export class DeadLetterRedriveService {
  constructor(
    private readonly rabbitmq: RabbitMQService,
    @InjectPinoLogger(DeadLetterRedriveService.name) private readonly logger: PinoLogger,
  ) {}

  async redrive(options: RedriveOptions): Promise<RedriveReport> {
    const channel = await this.rabbitmq.openChannel(CONNECTION_TIMEOUT_MS);
    const kept: Message[] = [];
    const report: RedriveReport = {
      dryRun: options.dryRun,
      scanned: 0,
      redriven: 0,
      wouldRedrive: 0,
      skipped: 0,
      unknownOrigin: 0,
      items: [],
    };
    try {
      while (
        report.scanned < options.scanLimit &&
        report.redriven + report.wouldRedrive < options.limit
      ) {
        // Сообщения, оставленные в DLQ, не подтверждены до конца команды: get их не вернёт снова.
        const message = await channel.get(BET_EVENTS_DEAD_LETTER_QUEUE, { noAck: false });
        if (message === false) {
          break;
        }
        report.scanned += 1;
        await this.handle(channel, message, options, report, kept);
      }
    } finally {
      // Не возвращённые сообщения остаются в DLQ: NACK с requeue возвращает их на место.
      // Если канал уже закрыт, брокер вернул их сам.
      for (const message of kept) {
        safely(() => channel.nack(message, false, true));
      }
      await channel.close().catch(() => undefined);
    }
    this.logger.info(
      {
        dryRun: report.dryRun,
        scanned: report.scanned,
        redriven: report.redriven,
        wouldRedrive: report.wouldRedrive,
        skipped: report.skipped,
        unknownOrigin: report.unknownOrigin,
      },
      'DLQ redrive finished',
    );
    return report;
  }

  private async handle(
    channel: ConfirmChannel,
    message: GetMessage,
    options: RedriveOptions,
    report: RedriveReport,
    kept: Message[],
  ): Promise<void> {
    const queue = originQueueOf(message);
    const routingKey = queue === undefined ? undefined : ROUTING_KEY_BY_QUEUE[queue];
    const item: RedriveItem = {
      messageId: stringProperty(message, 'messageId'),
      queue,
      routingKey,
      lastErrorCode: stringHeader(message, HEADERS.lastErrorCode),
      retryAttempt: integerHeader(message, HEADERS.retryAttempt),
      redriveCount: integerHeader(message, HEADERS.redriveCount) ?? 0,
      action: 'skipped',
    };
    report.items.push(item);

    if (routingKey === undefined) {
      item.action = 'unknown_origin';
      report.unknownOrigin += 1;
      kept.push(message);
      return;
    }
    const matches =
      (options.queue === undefined || options.queue === queue) &&
      (options.errorCode === undefined || options.errorCode === item.lastErrorCode);
    if (!matches) {
      report.skipped += 1;
      kept.push(message);
      return;
    }
    if (options.dryRun) {
      item.action = 'would_redrive';
      report.wouldRedrive += 1;
      kept.push(message);
      return;
    }

    const headers = republishedHeaders(message);
    delete headers[HEADERS.retryAttempt];
    delete headers[HEADERS.lastErrorCode];
    headers[HEADERS.redriveCount] = item.redriveCount + 1;
    try {
      await this.rabbitmq.publishEvent(routingKey, message.content, {
        ...republishedProperties(message),
        headers,
      });
    } catch (error) {
      // Копия не подтверждена: сообщение остаётся в DLQ, команда останавливается.
      kept.push(message);
      this.logger.error(
        { messageId: item.messageId, queue, ...describeError(error) },
        'Failed to redrive a DLQ message',
      );
      throw error;
    }
    try {
      channel.ack(message);
    } catch (error) {
      // Копия уже в очереди, а оригинал брокер вернёт в DLQ: при следующем запуске он станет
      // дубликатом и будет подтверждён без повторного применения (идемпотентность).
      this.logger.error(
        { messageId: item.messageId, queue, ...describeError(error) },
        'DLQ channel closed after the copy was published, the original stays in the DLQ',
      );
      throw error;
    }
    item.action = 'redriven';
    report.redriven += 1;
    this.logger.info(
      { messageId: item.messageId, queue, redriveCount: item.redriveCount + 1 },
      'DLQ message returned to its queue',
    );
  }
}

/**
 * Очередь, из которой сообщение отклонено в DLQ. Сначала самая свежая запись x-death
 * с причиной rejected: x-first-death-queue у события, прошедшего retry, указывает на
 * retry-очередь (там оно «умерло» первым — по TTL).
 */
export function originQueueOf(message: Message): string | undefined {
  const headers = (message.properties.headers ?? {}) as Record<string, unknown>;
  const deaths = Array.isArray(headers['x-death']) ? (headers['x-death'] as unknown[]) : [];
  for (const death of deaths) {
    if (typeof death !== 'object' || death === null) {
      continue;
    }
    const { queue, reason } = death as { queue?: unknown; reason?: unknown };
    if (reason === 'rejected' && typeof queue === 'string' && queue in ROUTING_KEY_BY_QUEUE) {
      return queue;
    }
  }
  for (const header of ['x-last-death-queue', 'x-first-death-queue']) {
    const queue = headers[header];
    if (typeof queue === 'string' && queue in ROUTING_KEY_BY_QUEUE) {
      return queue;
    }
  }
  return undefined;
}

function stringProperty(message: Message, name: 'messageId'): string | undefined {
  const value: unknown = (message.properties as { messageId?: unknown })[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function stringHeader(message: Message, name: string): string | undefined {
  const value: unknown = message.properties.headers?.[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function integerHeader(message: Message, name: string): number | undefined {
  const value: unknown = message.properties.headers?.[name];
  const number = typeof value === 'number' ? value : Number(value);
  return value !== undefined && Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function safely(action: () => void): void {
  try {
    action();
  } catch {
    // Канал закрыт: брокер сам вернёт неподтверждённые сообщения в DLQ.
  }
}
