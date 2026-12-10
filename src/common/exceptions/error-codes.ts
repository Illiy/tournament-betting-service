/**
 * Стабильные коды ошибок обработки событий (§22.2: поле errorCode).
 * Используются в логах и как значения label метрик — набор ограничен.
 */
export enum ErrorCode {
  // Постоянные ошибки сообщения (§8.4): в DLQ без повторов.
  MALFORMED_MESSAGE = 'MALFORMED_MESSAGE',
  VALIDATION_FAILED = 'VALIDATION_FAILED',
  EVENT_TYPE_MISMATCH = 'EVENT_TYPE_MISMATCH',
  UNSUPPORTED_CURRENCY = 'UNSUPPORTED_CURRENCY',
  SCORE_OUT_OF_RANGE = 'SCORE_OUT_OF_RANGE',

  // Бизнес-конфликты (§8.4): фиксируются и уходят в DLQ.
  INVALID_STATE_TRANSITION = 'INVALID_STATE_TRANSITION',
  PLAYER_MISMATCH = 'PLAYER_MISMATCH',
  STALE_EVENT_VERSION = 'STALE_EVENT_VERSION',
  // Тот же eventId пришёл с другим содержимым (DEC-040).
  EVENT_ID_CONFLICT = 'EVENT_ID_CONFLICT',

  // Нарушение инварианта баланса при DEBIT (§21.5).
  SCORE_INVARIANT_VIOLATION = 'SCORE_INVARIANT_VIOLATION',

  // Ставка ещё не рассчитана: rollback пришёл раньше settlement (§9.4) — ограниченный retry.
  BET_NOT_FOUND = 'BET_NOT_FOUND',

  // Ошибки инфраструктуры.
  // PostgreSQL недоступен: consumers ждут базу, попытка не расходуется (DEC-037).
  DATABASE_UNAVAILABLE = 'DATABASE_UNAVAILABLE',
  // Истёк lock_timeout, statement_timeout или таймаут транзакции (DEC-036).
  DATABASE_TIMEOUT = 'DATABASE_TIMEOUT',
  DATABASE_TRANSACTION_FAILED = 'DATABASE_TRANSACTION_FAILED',
  DATABASE_CONSTRAINT_VIOLATION = 'DATABASE_CONSTRAINT_VIOLATION',
  UNEXPECTED_ERROR = 'UNEXPECTED_ERROR',
}
