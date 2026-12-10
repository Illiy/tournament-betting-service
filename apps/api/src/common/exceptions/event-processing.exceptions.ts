import { ErrorCode } from './error-codes';

/**
 * Категории ошибок обработки события (§8.4, §21.10, §26.6):
 * - permanent — сообщение непригодно к обработке, повтор не поможет → DLQ;
 * - conflict — несовместимый с состоянием ставки переход → фиксируется и уходит в DLQ;
 * - retryable — временная проблема → ограниченный delayed retry, затем DLQ.
 */
export type ErrorCategory = 'permanent' | 'conflict' | 'retryable';

/** Значение заголовка x-error-category и поля category в диагностике (§26.5, §29.3). */
export type ErrorCategoryLabel = 'PERMANENT' | 'BUSINESS_CONFLICT' | 'RETRYABLE';

const CATEGORY_LABELS: Readonly<Record<ErrorCategory, ErrorCategoryLabel>> = {
  permanent: 'PERMANENT',
  conflict: 'BUSINESS_CONFLICT',
  retryable: 'RETRYABLE',
};

export function categoryLabel(category: ErrorCategory): ErrorCategoryLabel {
  return CATEGORY_LABELS[category];
}

export abstract class EventProcessingError extends Error {
  abstract readonly category: ErrorCategory;

  protected constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** Некорректное сообщение: JSON, структура, тип события, версия схемы, сумма. */
export class InvalidEventError extends EventProcessingError {
  readonly category = 'permanent' as const;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details);
  }
}

/**
 * Валюты нет в snapshot курсов, действовавшем на settledAt ставки (§5.3, §26.2, §28.3).
 * Решается в транзакции settlement по истории версий, а не по текущей конфигурации Worker.
 */
export class UnsupportedCurrencyError extends EventProcessingError {
  readonly category = 'permanent' as const;

  constructor(
    readonly currency: string,
    /** settledAt и версия snapshot, в которой нет валюты. */
    context: { settledAt?: string; rateConfigVersion?: string } = {},
  ) {
    super(
      ErrorCode.UNSUPPORTED_CURRENCY,
      context.rateConfigVersion === undefined
        ? `Currency "${currency}" is not supported`
        : `Currency "${currency}" has no rate in the snapshot effective at settledAt`,
      { currency, ...context },
    );
  }
}

/**
 * Неизвестный playerId или пользователь не PLAYER (§26.2, §27.3). Пользователь автоматически
 * не создаётся; повтор не поможет — событие в DLQ.
 */
export class PlayerNotFoundError extends EventProcessingError {
  readonly category = 'permanent' as const;

  constructor(playerId: string) {
    super(ErrorCode.PLAYER_NOT_FOUND, 'Player does not exist or is not a PLAYER', { playerId });
  }
}

/** Рассчитанные очки не помещаются в NUMERIC(20,6). */
export class ScoreOutOfRangeError extends EventProcessingError {
  readonly category = 'permanent' as const;

  constructor(score: string) {
    super(ErrorCode.SCORE_OUT_OF_RANGE, 'Calculated score does not fit NUMERIC(20,6)', { score });
  }
}

/**
 * Итоговый счёт игрока после CREDIT не поместился бы в NUMERIC(20,6). Очки одной ставки
 * меньше 10^14, а сумма многих ставок — нет. Повтор даст тот же результат: событие в DLQ,
 * транзакция откатывается целиком.
 */
export class TotalScoreOutOfRangeError extends EventProcessingError {
  readonly category = 'permanent' as const;

  constructor(playerId: string, amount: string) {
    super(ErrorCode.SCORE_OUT_OF_RANGE, 'Player total score would not fit NUMERIC(20,6)', {
      playerId,
      amount,
    });
  }
}

/** Конфликт бизнес-состояния ставки (§8.4, §27.2, §27.5). */
export class BusinessConflictError extends EventProcessingError {
  readonly category = 'conflict' as const;

  constructor(
    code:
      | ErrorCode.INVALID_STATE_TRANSITION
      | ErrorCode.PLAYER_MISMATCH
      | ErrorCode.STALE_BET_VERSION
      | ErrorCode.BET_VERSION_CONFLICT,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(code, message, details);
  }
}

/**
 * eventId уже зарегистрирован в inbox для события с другим типом или содержимым (§26.7).
 * Это не повторная доставка, а integrity error источника: исходный эффект не меняется,
 * событие — в DLQ.
 */
export class EventIdConflictError extends EventProcessingError {
  readonly category = 'permanent' as const;

  constructor(eventId: string, registeredEventType: string) {
    super(
      ErrorCode.EVENT_ID_CONFLICT,
      'eventId is already registered for an event with different content',
      { eventId, registeredEventType },
    );
  }
}

/** Ставка для rollback не найдена: settlement ещё не обработан (§9.4). */
export class BetNotFoundError extends EventProcessingError {
  readonly category = 'retryable' as const;

  constructor(betId: string) {
    super(ErrorCode.BET_NOT_FOUND, 'Bet is not settled yet', { betId });
  }
}

/**
 * Предыдущая версия ставки ещё не применена: betVersion больше current + 1 (§27.5).
 * Событие не применяется и уходит в ограниченный delayed retry, после исчерпания — в DLQ.
 */
export class BetVersionGapError extends EventProcessingError {
  readonly category = 'retryable' as const;

  constructor(betId: string, appliedVersion: number, betVersion: number) {
    super(ErrorCode.BET_VERSION_GAP, 'A previous version of the bet has not been applied yet', {
      betId,
      appliedVersion,
      expectedVersion: appliedVersion + 1,
      betVersion,
    });
  }
}

/**
 * DEBIT не может быть применён: счёт игрока меньше списываемой суммы или отсутствует.
 * Нарушение бизнес-инварианта — транзакция откатывается целиком (§21.5).
 */
export class ScoreInvariantViolationError extends EventProcessingError {
  readonly category = 'permanent' as const;

  constructor(playerId: string, amount: string) {
    super(ErrorCode.SCORE_INVARIANT_VIOLATION, 'Player score is lower than the amount to debit', {
      playerId,
      amount,
    });
  }
}
