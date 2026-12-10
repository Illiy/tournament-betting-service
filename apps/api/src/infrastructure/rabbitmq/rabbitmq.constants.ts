/**
 * Топология RabbitMQ (§8.1, §29.1):
 *
 *   bet.events (topic)
 *     ├── bet.settled  ─┐
 *     └── bet.rollback ─┴→ bet.events.queue (single active consumer, DLX bet.dlx)
 *
 *   временная ошибка → bet.retry (direct)
 *     ├── retry.5s  → bet.retry.5s.queue  (TTL 5 s)  ─┐
 *     ├── retry.30s → bet.retry.30s.queue (TTL 30 s) ─┼→ по истечении TTL dead-letter в bet.events
 *     └── retry.2m  → bet.retry.2m.queue  (TTL 2 m)  ─┘   с исходным ключом из заголовка CC
 *
 *   постоянная ошибка, конфликт или исчерпанные повторы → явная публикация в bet.dlx
 *     ├── failed.settled  (и bet.settled — fallback через DLX очереди) → bet.settled.dlq
 *     └── failed.rollback (и bet.rollback)                              → bet.rollback.dlq
 *
 * Задержки retry берутся из конфигурации (RABBITMQ_RETRY_DELAYS_MS): их число — лимит повторов.
 */
export const BET_EVENTS_EXCHANGE = 'bet.events';
export const BET_RETRY_EXCHANGE = 'bet.retry';
export const BET_DEAD_LETTER_EXCHANGE = 'bet.dlx';

/** Одна общая очередь обоих типов событий: события ставки обрабатываются по порядку (§27.5). */
export const BET_EVENTS_QUEUE = 'bet.events.queue';

export const ROUTING_KEYS = {
  settled: 'bet.settled',
  rollback: 'bet.rollback',
} as const;

export type EventRoutingKey = (typeof ROUTING_KEYS)[keyof typeof ROUTING_KEYS];

export const EVENT_ROUTING_KEYS: readonly EventRoutingKey[] = [
  ROUTING_KEYS.settled,
  ROUTING_KEYS.rollback,
];

export function isEventRoutingKey(value: unknown): value is EventRoutingKey {
  return value === ROUTING_KEYS.settled || value === ROUTING_KEYS.rollback;
}

/** DLQ по типу события (§29.1). */
export const DEAD_LETTER_QUEUES = {
  settled: 'bet.settled.dlq',
  rollback: 'bet.rollback.dlq',
} as const;

export const ALL_DEAD_LETTER_QUEUES: readonly string[] = [
  DEAD_LETTER_QUEUES.settled,
  DEAD_LETTER_QUEUES.rollback,
];

/** Routing key явной публикации в bet.dlx: `failed.<тип>`. */
export const DEAD_LETTER_ROUTING_KEYS: Readonly<Record<EventRoutingKey, string>> = {
  [ROUTING_KEYS.settled]: 'failed.settled',
  [ROUTING_KEYS.rollback]: 'failed.rollback',
};

/** DLQ, в которую попадает событие данного типа. */
export const DEAD_LETTER_QUEUE_BY_EVENT: Readonly<Record<EventRoutingKey, string>> = {
  [ROUTING_KEYS.settled]: DEAD_LETTER_QUEUES.settled,
  [ROUTING_KEYS.rollback]: DEAD_LETTER_QUEUES.rollback,
};

/** Тип события по имени DLQ (для redrive). */
export const EVENT_BY_DEAD_LETTER_QUEUE: Readonly<Record<string, EventRoutingKey>> = {
  [DEAD_LETTER_QUEUES.settled]: ROUTING_KEYS.settled,
  [DEAD_LETTER_QUEUES.rollback]: ROUTING_KEYS.rollback,
};

/**
 * Метка задержки retry: 5000 → `5s`, 30000 → `30s`, 120000 → `2m`, иначе `<n>ms`.
 * Метка входит в имя очереди, поэтому TTL очереди всегда соответствует её имени:
 * смена задержки создаёт новую очередь, а не конфликт аргументов существующей.
 */
export function retryLabel(delayMs: number): string {
  if (!Number.isSafeInteger(delayMs) || delayMs <= 0) {
    throw new Error(`Retry delay must be a positive integer, got ${delayMs}`);
  }
  if (delayMs % 60_000 === 0) {
    return `${delayMs / 60_000}m`;
  }
  if (delayMs % 1_000 === 0) {
    return `${delayMs / 1_000}s`;
  }
  return `${delayMs}ms`;
}

/** Очередь отложенного повтора с данной задержкой: `bet.retry.<метка>.queue`. */
export function retryQueueName(delayMs: number): string {
  return `bet.retry.${retryLabel(delayMs)}.queue`;
}

/** Routing key в exchange bet.retry: `retry.<метка>`. */
export function retryRoutingKey(delayMs: number): string {
  return `retry.${retryLabel(delayMs)}`;
}

/** Имена retry-очередей для набора задержек (без повторов). */
export function retryQueueNames(delaysMs: readonly number[]): string[] {
  return [...new Set(delaysMs.map(retryQueueName))];
}

/** Заголовки AMQP, которые выставляет и читает приложение. */
export const HEADERS = {
  /** Номер повторной попытки обработки (0 — первая доставка). */
  retryAttempt: 'x-retry-attempt',
  /** Routing key исходной публикации (bet.settled | bet.rollback) у копий для retry и DLQ. */
  originalRoutingKey: 'x-original-routing-key',
  /** Стабильный код ошибки (§26.5, §29.3). */
  errorCode: 'x-error-code',
  /** Категория ошибки: RETRYABLE | PERMANENT | BUSINESS_CONFLICT. */
  errorCategory: 'x-error-category',
  /** Время отказа (ISO 8601) — момент публикации копии в DLQ. */
  failedAt: 'x-failed-at',
  /** eventId события (если известен) — фильтр DLQ без разбора payload. */
  eventId: 'x-event-id',
  /** betVersion события исходного формата задания (§27.1). */
  betVersion: 'x-bet-version',
  /** Correlation ID в заголовках копии (дублирует AMQP correlationId). */
  correlationId: 'correlationId',
  /** Код ошибки, из-за которой сообщение ушло на последний повтор. */
  lastErrorCode: 'x-last-error-code',
  /** Время ошибки (ISO 8601), из-за которой сообщение ушло на последний повтор (§29.3). */
  lastErrorAt: 'x-last-error-at',
  /** W3C Trace Context (§22.8). */
  traceparent: 'traceparent',
  /**
   * Уникальный идентификатор публикации: связывает basic.return брокера с публикацией,
   * которую не удалось маршрутизировать (mandatory, DEC-038). Новый при каждой публикации.
   */
  publishId: 'x-publish-id',
  /** Сколько раз сообщение возвращали из DLQ командой dlq:redrive (§29.4). */
  redriveCount: 'x-redrive-count',
  /** Sender-selected distribution: дополнительный routing key копии для retry. */
  cc: 'CC',
} as const;

/** Заголовки, которые брокер ставит сам при dead-lettering: при повторной публикации не копируются. */
export const BROKER_DEATH_HEADERS = [
  'x-death',
  'x-first-death-exchange',
  'x-first-death-queue',
  'x-first-death-reason',
  'x-last-death-exchange',
  'x-last-death-queue',
  'x-last-death-reason',
];

export const PRODUCER_APP_ID = 'tournament-betting';
