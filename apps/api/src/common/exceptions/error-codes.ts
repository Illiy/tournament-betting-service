/**
 * Стабильные коды ошибок обработки событий (§22.2: поле errorCode, §26.5, §29.3).
 * Используются в логах, заголовке x-error-code сообщений DLQ и как значения label метрик —
 * набор ограничен.
 */
export enum ErrorCode {
  // Постоянные ошибки сообщения (§8.4, §26.6): в DLQ без повторов.
  MALFORMED_MESSAGE = 'MALFORMED_MESSAGE',
  VALIDATION_FAILED = 'VALIDATION_FAILED',
  EVENT_TYPE_MISMATCH = 'EVENT_TYPE_MISMATCH',
  // Неизвестная версия JSON-схемы события (§26.6, §29.3): poison message.
  UNSUPPORTED_SCHEMA_VERSION = 'UNSUPPORTED_SCHEMA_VERSION',
  // Сумма записана с большим числом дробных знаков, чем разрешает валюта (§25.5, §26.3).
  DECIMAL_SCALE_EXCEEDED = 'DECIMAL_SCALE_EXCEEDED',
  UNSUPPORTED_CURRENCY = 'UNSUPPORTED_CURRENCY',
  SCORE_OUT_OF_RANGE = 'SCORE_OUT_OF_RANGE',
  // playerId не принадлежит зарегистрированному PLAYER; пользователь не создаётся (§27.3).
  PLAYER_NOT_FOUND = 'PLAYER_NOT_FOUND',
  // На settledAt нет snapshot курса валюты (§28.3): settlement без fallback-курса.
  RATE_SNAPSHOT_NOT_FOUND = 'RATE_SNAPSHOT_NOT_FOUND',
  // Тот же eventId пришёл с другим содержимым (§26.7): integrity error.
  EVENT_ID_CONFLICT = 'EVENT_ID_CONFLICT',

  // Бизнес-конфликты (§8.4, §27.2, §27.5): фиксируются и уходят в DLQ.
  INVALID_STATE_TRANSITION = 'INVALID_STATE_TRANSITION',
  PLAYER_MISMATCH = 'PLAYER_MISMATCH',
  // betVersion не больше уже применённой версии ставки: устаревшее событие.
  STALE_BET_VERSION = 'STALE_BET_VERSION',
  // Та же betVersion уже применена другим событием (другой eventId).
  BET_VERSION_CONFLICT = 'BET_VERSION_CONFLICT',

  // Нарушение инварианта баланса при DEBIT (§21.5).
  SCORE_INVARIANT_VIOLATION = 'SCORE_INVARIANT_VIOLATION',

  // Временные зависимости данных (§9.4, §27.5): ограниченный delayed retry, затем DLQ.
  // Ставки ещё нет: rollback пришёл раньше settlement.
  BET_NOT_FOUND = 'BET_NOT_FOUND',
  // Предыдущая версия ставки ещё не применена (betVersion > current + 1).
  BET_VERSION_GAP = 'BET_VERSION_GAP',

  // Ошибки инфраструктуры.
  // PostgreSQL недоступен: consumers ждут базу, попытка не расходуется (DEC-037).
  DATABASE_UNAVAILABLE = 'DATABASE_UNAVAILABLE',
  // Истёк lock_timeout, statement_timeout или таймаут транзакции (DEC-036).
  DATABASE_TIMEOUT = 'DATABASE_TIMEOUT',
  DATABASE_TRANSACTION_FAILED = 'DATABASE_TRANSACTION_FAILED',
  DATABASE_CONSTRAINT_VIOLATION = 'DATABASE_CONSTRAINT_VIOLATION',
  UNEXPECTED_ERROR = 'UNEXPECTED_ERROR',
}
