/**
 * Топология RabbitMQ (§8.1):
 *
 *   bet.events (topic)
 *     ├── bet.settled  → bet.settled.queue
 *     └── bet.rollback → bet.rollback.queue
 *
 *   временная ошибка → bet.events.retry (direct) → bet.<type>.retry.queue
 *     (per-message TTL, без consumers) → по истечении TTL dead-letter в bet.events → исходная очередь
 *
 *   постоянная ошибка или исчерпанные попытки → reject без requeue
 *     → bet.events.dlx (fanout) → bet.events.dlq
 */
export const BET_EVENTS_EXCHANGE = 'bet.events';
export const BET_EVENTS_RETRY_EXCHANGE = 'bet.events.retry';
export const BET_EVENTS_DEAD_LETTER_EXCHANGE = 'bet.events.dlx';
export const BET_EVENTS_DEAD_LETTER_QUEUE = 'bet.events.dlq';

export const ROUTING_KEYS = {
  settled: 'bet.settled',
  rollback: 'bet.rollback',
} as const;

export const QUEUES = {
  settled: 'bet.settled.queue',
  rollback: 'bet.rollback.queue',
  settledRetry: 'bet.settled.retry.queue',
  rollbackRetry: 'bet.rollback.retry.queue',
} as const;

/**
 * Routing key основной очереди. По нему публикуются копии для retry и возврат из DLQ:
 * сообщение всегда попадает в очередь своего типа, каким бы путём оно ни пришло (DEC-038).
 */
export const ROUTING_KEY_BY_QUEUE: Readonly<Record<string, string>> = {
  [QUEUES.settled]: ROUTING_KEYS.settled,
  [QUEUES.rollback]: ROUTING_KEYS.rollback,
};

/**
 * Очередь отложенного повтора каждой основной очереди. Номеру попытки из заголовка
 * x-retry-attempt верят, только если сообщение вернулось именно из неё (запись x-death брокера).
 */
export const RETRY_QUEUE_BY_QUEUE: Readonly<Record<string, string>> = {
  [QUEUES.settled]: QUEUES.settledRetry,
  [QUEUES.rollback]: QUEUES.rollbackRetry,
};

/** Заголовки AMQP, которые выставляет и читает приложение. */
export const HEADERS = {
  /** Номер повторной попытки обработки (0 — первая доставка). */
  retryAttempt: 'x-retry-attempt',
  /** Код ошибки, из-за которой сообщение ушло на повтор. */
  lastErrorCode: 'x-last-error-code',
  /** W3C Trace Context (§22.8). */
  traceparent: 'traceparent',
  /**
   * Уникальный идентификатор публикации: связывает basic.return брокера с публикацией,
   * которую не удалось маршрутизировать (mandatory, DEC-038). Новый при каждой публикации.
   */
  publishId: 'x-publish-id',
  /** Сколько раз сообщение возвращали из DLQ командой dlq:redrive (DEC-041). */
  redriveCount: 'x-redrive-count',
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
