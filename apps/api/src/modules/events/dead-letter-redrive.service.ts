import { Injectable } from '@nestjs/common';
import type { ConfirmChannel, GetMessage, Message } from 'amqplib';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { isAnyUuid } from '../../common/decorators/validation.decorators';
import { describeError } from '../../common/utils/sanitize.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import {
  ALL_DEAD_LETTER_QUEUES,
  DEAD_LETTER_QUEUES,
  EVENT_BY_DEAD_LETTER_QUEUE,
  type EventRoutingKey,
  HEADERS,
  isEventRoutingKey,
} from '../../infrastructure/rabbitmq/rabbitmq.constants';
import {
  RabbitMQService,
  republishedHeaders,
  republishedProperties,
} from '../../infrastructure/rabbitmq/rabbitmq.service';

/** DLQ по типу события (§29.1): settled — bet.settled.dlq, rollback — bet.rollback.dlq. */
export type DeadLetterQueueKind = keyof typeof DEAD_LETTER_QUEUES;
export const DEAD_LETTER_QUEUE_KINDS = Object.keys(DEAD_LETTER_QUEUES) as DeadLetterQueueKind[];

/** Кто и почему запускает replay: обязательны для реального replay (§29.4, §31.2). */
export interface ReplayAuthorization {
  /** Исполнитель: email администратора или имя оператора CLI. */
  actor: string;
  /** Пользователь-ADMIN, если replay запущен через API; для CLI — не задан. */
  actorId?: string;
  reason: string;
  requestId?: string;
}

export interface RedriveOptions {
  /** Сколько подходящих сообщений вернуть (или показать в dry-run), не больше. */
  limit: number;
  /** Сколько сообщений просмотреть в каждой DLQ, не больше: защита от удержания всей очереди. */
  scanLimit: number;
  /** Только эта DLQ; по умолчанию — обе. */
  queue?: DeadLetterQueueKind;
  /** Только сообщения с этим кодом ошибки (x-error-code, у старых копий — x-last-error-code). */
  errorCode?: string;
  /** Только событие с этим eventId (заголовок x-event-id или AMQP messageId). */
  eventId?: string;
  /** Только события этой ставки (betId из payload). */
  betId?: string;
  /**
   * Только показать, что было бы возвращено. По умолчанию true: реальный replay требует явного
   * dryRun: false и authorization (§29.4).
   */
  dryRun?: boolean;
  authorization?: ReplayAuthorization;
}

/** Одно сообщение DLQ в отчёте: только служебные поля, без payload. */
export interface RedriveItem {
  queue: string;
  eventId?: string;
  messageId?: string;
  betId?: string;
  /** Routing key, с которым событие вернётся в bet.events. */
  routingKey?: EventRoutingKey;
  errorCode?: string;
  errorCategory?: string;
  retryAttempt?: number;
  failedAt?: string;
  redriveCount: number;
  action: 'redriven' | 'would_redrive' | 'skipped' | 'unknown_type';
}

export interface RedriveReport {
  dryRun: boolean;
  /** Сколько сообщений прочитано из DLQ. */
  scanned: number;
  /** Сколько возвращено в bet.events. */
  redriven: number;
  /** Подошли под фильтры, но не возвращены (dry-run). */
  wouldRedrive: number;
  /** Не подошли под фильтры: остались в DLQ. */
  skipped: number;
  /** Тип события неизвестен: остались в DLQ. */
  unknownType: number;
  items: RedriveItem[];
}

/** Replay без подтверждённого исполнителя и причины запрещён (§29.4). */
export class ReplayNotAuthorizedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayNotAuthorizedError';
  }
}

export const DLQ_REPLAY_AUDIT_ACTION = 'dlq.replay';

const CONNECTION_TIMEOUT_MS = 10_000;
/** Заголовки отказа: при replay снимаются, событие обрабатывается как новая доставка. */
const FAILURE_HEADERS: readonly string[] = [
  HEADERS.retryAttempt,
  HEADERS.lastErrorCode,
  HEADERS.lastErrorAt,
  HEADERS.errorCode,
  HEADERS.errorCategory,
  HEADERS.failedAt,
  HEADERS.originalRoutingKey,
];
const MAX_ACTOR_LENGTH = 320;
const MAX_REASON_LENGTH = 500;

/**
 * Просмотр DLQ и безопасный replay (§29.4, DEC-041, DEC-068): команда `dlq:redrive`. HTTP API для
 * replay нет: вернуть события может только оператор с доступом к сервису cli, пользователь
 * RabbitMQ которого читает DLQ (DEC-067).
 *
 * По умолчанию — dry-run: сообщения только показываются. Реальный replay требует исполнителя
 * и причины и пишет запись в admin_audit_log (кто, когда, почему, что) до возврата первого
 * сообщения: без записи аудита replay не выполняется.
 *
 * Каждое сообщение читается с ручным подтверждением, публикуется в `bet.events` с routing key
 * своего типа и только после publisher confirm удаляется из DLQ. eventId не меняется: replay
 * не обходит идемпотентность — уже применённое событие станет дубликатом. Метаданные отказа
 * и счётчик retry снимаются, `x-redrive-count` увеличивается. Не подошедшие под фильтры
 * сообщения остаются в DLQ в прежнем порядке.
 */
@Injectable()
export class DeadLetterRedriveService {
  constructor(
    private readonly rabbitmq: RabbitMQService,
    private readonly prisma: PrismaService,
    @InjectPinoLogger(DeadLetterRedriveService.name) private readonly logger: PinoLogger,
  ) {}

  async redrive(options: RedriveOptions): Promise<RedriveReport> {
    const dryRun = options.dryRun !== false;
    const authorization = dryRun ? undefined : validAuthorization(options.authorization);
    const queues =
      options.queue === undefined ? ALL_DEAD_LETTER_QUEUES : [DEAD_LETTER_QUEUES[options.queue]];
    const report: RedriveReport = {
      dryRun,
      scanned: 0,
      redriven: 0,
      wouldRedrive: 0,
      skipped: 0,
      unknownType: 0,
      items: [],
    };

    if (authorization) {
      // Аудит до первого возврата: replay без записи о том, кто и зачем его запустил, недопустим.
      await this.audit(authorization, options, queues);
    }

    const channel = await this.rabbitmq.openChannel(CONNECTION_TIMEOUT_MS);
    const kept: Message[] = [];
    try {
      for (const queue of queues) {
        let scanned = 0;
        // Сколько сообщений было в DLQ в начале команды. Событие, которое после replay снова
        // не прошло обработку, worker возвращает в конец DLQ новой копией; без этой границы
        // цикл забирал бы его снова и снова, пока не упрётся в --limit.
        let present: number | undefined;
        while (
          scanned < options.scanLimit &&
          (present === undefined || scanned < present) &&
          report.redriven + report.wouldRedrive < options.limit
        ) {
          // Сообщения, оставленные в DLQ, не подтверждены до конца команды: get их не вернёт снова.
          const message = await channel.get(queue, { noAck: false });
          if (message === false) {
            break;
          }
          // basic.get-ok: messageCount — сколько сообщений осталось в очереди после выданного.
          present ??= message.fields.messageCount + 1;
          scanned += 1;
          report.scanned += 1;
          await this.handle(channel, queue, message, options, dryRun, report, kept);
        }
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
        dryRun,
        actor: authorization?.actor,
        scanned: report.scanned,
        redriven: report.redriven,
        wouldRedrive: report.wouldRedrive,
        skipped: report.skipped,
        unknownType: report.unknownType,
      },
      'DLQ redrive finished',
    );
    return report;
  }

  private async handle(
    channel: ConfirmChannel,
    queue: string,
    message: GetMessage,
    options: RedriveOptions,
    dryRun: boolean,
    report: RedriveReport,
    kept: Message[],
  ): Promise<void> {
    const item = describeDeadLetter(queue, message);
    report.items.push(item);

    if (item.routingKey === undefined) {
      item.action = 'unknown_type';
      report.unknownType += 1;
      kept.push(message);
      return;
    }
    const matches =
      (options.errorCode === undefined || options.errorCode === item.errorCode) &&
      (options.eventId === undefined || sameId(options.eventId, item.eventId)) &&
      (options.betId === undefined || sameId(options.betId, item.betId));
    if (!matches) {
      item.action = 'skipped';
      report.skipped += 1;
      kept.push(message);
      return;
    }
    if (dryRun) {
      item.action = 'would_redrive';
      report.wouldRedrive += 1;
      kept.push(message);
      return;
    }

    const headers = republishedHeaders(message);
    for (const header of FAILURE_HEADERS) {
      delete headers[header];
    }
    headers[HEADERS.redriveCount] = item.redriveCount + 1;
    try {
      await this.rabbitmq.publishEvent(item.routingKey, message.content, {
        ...republishedProperties(message),
        headers,
      });
    } catch (error) {
      // Копия не подтверждена: сообщение остаётся в DLQ, команда останавливается.
      kept.push(message);
      this.logger.error(
        { eventId: item.eventId, queue, ...describeError(error) },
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
        { eventId: item.eventId, queue, ...describeError(error) },
        'DLQ channel closed after the copy was published, the original stays in the DLQ',
      );
      throw error;
    }
    item.action = 'redriven';
    report.redriven += 1;
    this.logger.info(
      {
        eventId: item.eventId,
        queue,
        routingKey: item.routingKey,
        redriveCount: item.redriveCount + 1,
      },
      'DLQ message returned to bet.events',
    );
  }

  /** Запись admin_audit_log о replay (§29.4, §31.2): actor, action, target, reason, details. */
  private async audit(
    authorization: ReplayAuthorization,
    options: RedriveOptions,
    queues: readonly string[],
  ): Promise<void> {
    const details = {
      queues,
      limit: options.limit,
      scanLimit: options.scanLimit,
      filters: {
        errorCode: options.errorCode ?? null,
        eventId: options.eventId ?? null,
        betId: options.betId ?? null,
      },
    };
    await this.prisma.$executeRaw`
      INSERT INTO admin_audit_log (actor_id, actor, action, target, reason, request_id, details)
      VALUES (
        ${authorization.actorId ?? null}::uuid,
        ${authorization.actor},
        ${DLQ_REPLAY_AUDIT_ACTION},
        ${queues.join(',')},
        ${authorization.reason},
        ${authorization.requestId ?? null},
        ${JSON.stringify(details)}::jsonb
      )
    `;
    this.logger.info(
      { actor: authorization.actor, reason: authorization.reason, ...details },
      'DLQ replay authorized and audited',
    );
  }
}

/** Служебные поля сообщения DLQ: тип, eventId, причина отказа. Payload в отчёт не попадает. */
export function describeDeadLetter(queue: string, message: Message): RedriveItem {
  return {
    queue,
    eventId: lowerUuid(stringHeader(message, HEADERS.eventId) ?? messageIdOf(message)),
    messageId: messageIdOf(message),
    betId: betIdOf(message),
    routingKey: eventTypeOf(queue, message),
    errorCode:
      stringHeader(message, HEADERS.errorCode) ?? stringHeader(message, HEADERS.lastErrorCode),
    errorCategory: stringHeader(message, HEADERS.errorCategory),
    retryAttempt: integerHeader(message, HEADERS.retryAttempt),
    failedAt: stringHeader(message, HEADERS.failedAt),
    redriveCount: integerHeader(message, HEADERS.redriveCount) ?? 0,
    action: 'skipped',
  };
}

/**
 * Тип события сообщения DLQ: DLQ разделены по типу (§29.1), поэтому тип — по очереди.
 * Копия неизвестного типа уходит в DLQ settlement как в карантин: её тип проверяется по
 * x-original-routing-key, и если он не тип события — сообщение остаётся в DLQ.
 */
function eventTypeOf(queue: string, message: Message): EventRoutingKey | undefined {
  const byQueue = EVENT_BY_DEAD_LETTER_QUEUE[queue];
  const original = stringHeader(message, HEADERS.originalRoutingKey);
  if (original !== undefined) {
    return isEventRoutingKey(original) && original === byQueue ? original : undefined;
  }
  return byQueue;
}

function validAuthorization(authorization: ReplayAuthorization | undefined): ReplayAuthorization {
  const actor = authorization?.actor.trim() ?? '';
  const reason = authorization?.reason.trim() ?? '';
  if (actor.length === 0 || reason.length === 0) {
    throw new ReplayNotAuthorizedError('DLQ replay requires an actor and a reason');
  }
  if (actor.length > MAX_ACTOR_LENGTH || reason.length > MAX_REASON_LENGTH) {
    throw new ReplayNotAuthorizedError(
      `DLQ replay actor must be at most ${MAX_ACTOR_LENGTH} and reason at most ${MAX_REASON_LENGTH} characters`,
    );
  }
  if (authorization?.actorId !== undefined && !isAnyUuid(authorization.actorId)) {
    throw new ReplayNotAuthorizedError('DLQ replay actorId must be a UUID');
  }
  return { ...authorization, actor, reason };
}

function sameId(expected: string, actual: string | undefined): boolean {
  return actual !== undefined && expected.toLowerCase() === actual.toLowerCase();
}

function lowerUuid(value: string | undefined): string | undefined {
  return isAnyUuid(value) ? value.toLowerCase() : value;
}

function messageIdOf(message: Message): string | undefined {
  const value: unknown = (message.properties as { messageId?: unknown }).messageId;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** betId из payload — только корректный UUID; тело не JSON — betId неизвестен. */
function betIdOf(message: Message): string | undefined {
  try {
    const payload: unknown = JSON.parse(message.content.toString('utf8'));
    if (typeof payload === 'object' && payload !== null) {
      const betId = (payload as { betId?: unknown }).betId;
      return isAnyUuid(betId) ? betId.toLowerCase() : undefined;
    }
  } catch {
    // Некорректный JSON: такие сообщения тоже попадают в DLQ.
  }
  return undefined;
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
