import { ErrorCode } from './error-codes';

/**
 * Категории ошибок обработки события (§8.4, §21.10):
 * - permanent — сообщение непригодно к обработке, повтор не поможет → DLQ;
 * - conflict — несовместимый с состоянием ставки переход → фиксируется и уходит в DLQ;
 * - retryable — временная проблема → ограниченный retry, затем DLQ.
 */
export type ErrorCategory = 'permanent' | 'conflict' | 'retryable';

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

/** Некорректное сообщение: JSON, структура, тип события, валюта. */
export class InvalidEventError extends EventProcessingError {
  readonly category = 'permanent' as const;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details);
  }
}

/** Валюта отсутствует в конфигурации курсов (§7.2). */
export class UnsupportedCurrencyError extends EventProcessingError {
  readonly category = 'permanent' as const;

  constructor(readonly currency: string) {
    super(ErrorCode.UNSUPPORTED_CURRENCY, `Currency "${currency}" is not supported`, { currency });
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

/** Конфликт бизнес-состояния ставки (§8.4, §21.3). */
export class BusinessConflictError extends EventProcessingError {
  readonly category = 'conflict' as const;

  constructor(
    code:
      | ErrorCode.INVALID_STATE_TRANSITION
      | ErrorCode.PLAYER_MISMATCH
      | ErrorCode.STALE_EVENT_VERSION,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(code, message, details);
  }
}

/**
 * eventId уже зарегистрирован в inbox для события с другим типом или содержимым (DEC-040).
 * Это не повторная доставка, а ошибка источника: исходный эффект не меняется, событие — в DLQ.
 */
export class EventIdConflictError extends EventProcessingError {
  readonly category = 'conflict' as const;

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
