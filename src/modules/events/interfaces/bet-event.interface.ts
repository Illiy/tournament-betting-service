/** Типы событий и routing key в RabbitMQ (§8.1). */
export const BET_EVENT_TYPES = ['bet.settled', 'bet.rollback'] as const;
export type BetEventType = (typeof BET_EVENT_TYPES)[number];

/** Поля, которыми расширен исходный формат события из задания (§5.1, DEC-016). */
export const ENVELOPE_FIELDS = ['eventId', 'eventType', 'eventVersion', 'occurredAt'] as const;

/**
 * Версия события в исходном формате, где нет eventVersion (DEC-016): место события
 * в жизненном цикле ставки. Settlement — первое событие ставки, rollback — следующее.
 */
export const LIFECYCLE_EVENT_VERSION: Readonly<Record<BetEventType, number>> = {
  'bet.settled': 1,
  'bet.rollback': 2,
};

/** Метаданные, которыми расширен исходный контракт (§5.1). */
export interface BetEventEnvelope {
  /** Уникальный идентификатор конкретного события. */
  eventId: string;
  eventType: BetEventType;
  /** Версия события для конкретной ставки. */
  eventVersion: number;
  occurredAt: string;
}

export interface BetSettledEvent extends BetEventEnvelope {
  eventType: 'bet.settled';
  betId: string;
  playerId: string;
  currency: string;
  /** Десятичная строка. */
  stake: string;
  /** Десятичная строка. */
  winAmount: string;
  settledAt: string;
}

export interface BetRollbackEvent extends BetEventEnvelope {
  eventType: 'bet.rollback';
  betId: string;
  playerId: string;
}

export type BetEvent = BetSettledEvent | BetRollbackEvent;
