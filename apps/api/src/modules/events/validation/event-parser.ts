import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidationError } from 'class-validator';

import { isAnyUuid } from '../../../common/decorators/validation.decorators';
import { ErrorCode } from '../../../common/exceptions/error-codes';
import { InvalidEventError } from '../../../common/exceptions/event-processing.exceptions';
import { BetRollbackEventDto } from '../dto/bet-rollback-event.dto';
import { BetSettledEventDto } from '../dto/bet-settled-event.dto';
import { eventTimeViolations } from '../event-time';
import {
  type BetEvent,
  type BetEventType,
  ENVELOPE_FIELDS,
  isBetEventType,
  MAX_INT32,
  SUPPORTED_SCHEMA_VERSIONS,
} from '../interfaces/bet-event.interface';
import { AMOUNT_MAX_SCALE, decimalScale } from './decimal-amount';

/**
 * Формат события (§5.1, §27.1): расширенный — с eventId, eventType, schemaVersion, betVersion
 * и occurredAt в теле; исходный из задания — без них: eventId берётся из AMQP messageId,
 * тип — из routing key, betVersion — из заголовка x-bet-version, schemaVersion отсутствует.
 */
export type EventContract = 'extended' | 'original';

/** Транспортные данные сообщения, нужные для разбора события. */
export interface EventSource {
  /** Тип события по доверенному routing key; undefined — ключ не является типом события. */
  routingEventType: BetEventType | undefined;
  /** AMQP messageId. */
  messageId: unknown;
  /** Значение AMQP-заголовка x-bet-version. */
  betVersionHeader: unknown;
  /** AMQP timestamp, секунды Unix. */
  amqpTimestamp: unknown;
  /** Момент получения сообщения, мс. */
  receivedAtMs: number;
}

export interface ParsedEvent {
  event: BetEvent;
  contract: EventContract;
}

const PLACEHOLDER_EVENT_ID = '00000000-0000-4000-8000-000000000000';

/** Самый поздний AMQP timestamp, который даёт корректную строку ISO 8601: 9999-12-31T23:59:59Z. */
const MAX_AMQP_TIMESTAMP_SECONDS = 253_402_300_799;

/** Тело сообщения — JSON-объект; иначе сообщение некорректно (§8.4). */
export function decodePayload(content: Buffer): Record<string, unknown> {
  let payload: unknown;
  try {
    payload = JSON.parse(content.toString('utf8'));
  } catch {
    throw new InvalidEventError(ErrorCode.MALFORMED_MESSAGE, 'Message body is not valid JSON');
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new InvalidEventError(ErrorCode.MALFORMED_MESSAGE, 'Message body must be a JSON object');
  }
  return payload as Record<string, unknown>;
}

/** Расширенный формат — если в payload есть хотя бы одно поле расширения; иначе исходный. */
export function contractOf(payload: Record<string, unknown>): EventContract {
  return ENVELOPE_FIELDS.some((field) => payload[field] !== undefined) ? 'extended' : 'original';
}

/** Положительное целое, помещающееся в INTEGER: число или строка цифр (значение заголовка). */
export function positiveInt32(value: unknown): number | undefined {
  let number: number | undefined;
  if (typeof value === 'number') {
    number = value;
  } else if (typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value)) {
    number = Number(value);
  }
  return number !== undefined && Number.isSafeInteger(number) && number >= 1 && number <= MAX_INT32
    ? number
    : undefined;
}

/**
 * Разбор и проверка события независимо от Producer (§26.1–26.3): формат, версия схемы, тип,
 * структура, время и scale сумм по правилам валюты.
 *
 * Поддерживается ли валюта, здесь не решается: это делает snapshot курсов, действовавший на
 * settledAt, в транзакции settlement (§28.3). Иначе событие, отложенное до смены
 * конфигурации, отклонялось бы по текущему списку валют Worker, хотя курс на его settledAt есть.
 *
 * Ошибки — постоянные (InvalidEventError): такие сообщения не повторяются, а уходят в DLQ (§29.3).
 */
export class EventParser {
  /**
   * @param currencyScales допустимое число дробных знаков суммы по валютам текущей конфигурации.
   */
  constructor(private readonly currencyScales: ReadonlyMap<string, number>) {}

  parse(payload: Record<string, unknown>, source: EventSource): ParsedEvent {
    const contract = contractOf(payload);
    const violations: string[] = [];

    if (contract === 'extended') {
      assertSupportedSchema(payload, violations);
    }
    const eventType = resolveEventType(payload, contract, source.routingEventType);
    const envelope =
      contract === 'original' ? originalEnvelope(eventType, source, violations) : undefined;

    const plain: Record<string, unknown> = { ...payload, ...envelope };
    const event: BetEvent =
      eventType === 'bet.settled'
        ? plainToInstance(BetSettledEventDto, plain)
        : plainToInstance(BetRollbackEventDto, plain);
    const errors = validateSync(event, { whitelist: true, forbidUnknownValues: true });
    violations.push(...summarize(errors));
    if (violations.length > 0) {
      throw new InvalidEventError(ErrorCode.VALIDATION_FAILED, 'Event failed validation', {
        violations,
      });
    }

    const timeViolations = eventTimeViolations(event, source.receivedAtMs);
    if (timeViolations.length > 0) {
      throw new InvalidEventError(ErrorCode.VALIDATION_FAILED, 'Event failed validation', {
        violations: timeViolations,
      });
    }

    if (event.eventType === 'bet.settled') {
      this.assertAmountsFitCurrency(event.currency, {
        stake: event.stake,
        winAmount: event.winAmount,
      });
    }
    return { event, contract };
  }

  /**
   * Scale сумм по правилам валюты (§25.5, §26.3): без молчаливого округления. Валюты нет в
   * текущей конфигурации (её убрали, а событие отложено) — правила её scale тоже нет: суммы
   * ограничиваются точностью хранения NUMERIC(20,8), а поддержку валюты проверит snapshot
   * на settledAt.
   */
  private assertAmountsFitCurrency(currency: string, amounts: Record<string, string>): void {
    const maxScale = this.currencyScales.get(currency) ?? AMOUNT_MAX_SCALE;
    const exceeded = Object.entries(amounts).filter(([, value]) => decimalScale(value) > maxScale);
    if (exceeded.length > 0) {
      throw new InvalidEventError(
        ErrorCode.DECIMAL_SCALE_EXCEEDED,
        `Amount has more fraction digits than ${currency} allows`,
        {
          currency,
          maxScale,
          violations: exceeded.map(([field]) => `${field}:${ErrorCode.DECIMAL_SCALE_EXCEEDED}`),
        },
      );
    }
  }
}

/**
 * Неизвестная версия схемы — poison message (§26.6, §29.3): остальной payload в ней может быть
 * устроен иначе, поэтому проверка идёт до разбора полей.
 */
function assertSupportedSchema(payload: Record<string, unknown>, violations: string[]): void {
  const schemaVersion = payload.schemaVersion;
  if (schemaVersion === null) {
    // В расширенном формате версия схемы обязательна: null допустим только для исходного.
    violations.push('schemaVersion:isNotNull');
    return;
  }
  if (
    typeof schemaVersion === 'number' &&
    Number.isSafeInteger(schemaVersion) &&
    schemaVersion >= 1 &&
    !SUPPORTED_SCHEMA_VERSIONS.includes(schemaVersion)
  ) {
    throw new InvalidEventError(
      ErrorCode.UNSUPPORTED_SCHEMA_VERSION,
      `Event schemaVersion ${schemaVersion} is not supported`,
      { schemaVersion, supportedSchemaVersions: SUPPORTED_SCHEMA_VERSIONS },
    );
  }
}

/**
 * Тип события: routing key, с которым событие опубликовано, и eventType из тела (расширенный
 * формат) должны совпадать. Без известного routing key (публикация в очередь в обход bet.events)
 * тип берётся из тела; у исходного формата тогда тип определить нельзя.
 */
function resolveEventType(
  payload: Record<string, unknown>,
  contract: EventContract,
  routingEventType: BetEventType | undefined,
): BetEventType {
  const payloadType = contract === 'extended' ? payload.eventType : undefined;
  if (routingEventType !== undefined) {
    if (payloadType !== undefined && payloadType !== routingEventType) {
      throw new InvalidEventError(
        ErrorCode.EVENT_TYPE_MISMATCH,
        `Event type does not match the routing key ${routingEventType}`,
        {
          receivedEventType:
            typeof payloadType === 'string' ? payloadType.slice(0, 50) : typeof payloadType,
        },
      );
    }
    return routingEventType;
  }
  if (isBetEventType(payloadType)) {
    return payloadType;
  }
  throw new InvalidEventError(ErrorCode.VALIDATION_FAILED, 'Event type cannot be determined', {
    violations: [
      contract === 'extended' ? 'eventType:isBetEventType' : 'routingKey:isBetEventType',
    ],
  });
}

/**
 * Метаданные события исходного формата (§5.1, §27.1): eventId — AMQP messageId (betId не может
 * быть идентификатором события), тип — routing key, betVersion — заголовок x-bet-version,
 * schemaVersion отсутствует, occurredAt — AMQP timestamp или время получения.
 */
function originalEnvelope(
  eventType: BetEventType,
  source: EventSource,
  violations: string[],
): Record<string, unknown> {
  const messageId = source.messageId;
  const betVersion = positiveInt32(source.betVersionHeader);
  if (!isAnyUuid(messageId)) {
    violations.push('messageId:isUuid');
  }
  if (betVersion === undefined) {
    violations.push('x-bet-version:isPositiveInteger');
  }
  // Нарушения уже записаны: заглушки только избавляют от повторных нарушений тех же полей
  // в проверке DTO и наружу не попадают — событие с нарушениями отклоняется целиком.
  return {
    eventId: isAnyUuid(messageId) ? messageId.toLowerCase() : PLACEHOLDER_EVENT_ID,
    eventType,
    schemaVersion: null,
    betVersion: betVersion ?? 1,
    occurredAt: occurredAtOf(source.amqpTimestamp, source.receivedAtMs),
  };
}

/** Время события исходного формата: AMQP timestamp (секунды Unix), иначе время получения. */
function occurredAtOf(timestamp: unknown, receivedAtMs: number): string {
  if (
    typeof timestamp === 'number' &&
    Number.isSafeInteger(timestamp) &&
    timestamp > 0 &&
    timestamp <= MAX_AMQP_TIMESTAMP_SECONDS
  ) {
    return new Date(timestamp * 1000).toISOString();
  }
  return new Date(receivedAtMs).toISOString();
}

/** Имена полей и нарушенных правил — без значений из payload. */
function summarize(errors: ValidationError[], prefix = ''): string[] {
  return errors.flatMap((error) => {
    const path = `${prefix}${error.property}`;
    const own = Object.keys(error.constraints ?? {}).map((rule) => `${path}:${rule}`);
    return [...own, ...summarize(error.children ?? [], `${path}.`)];
  });
}
