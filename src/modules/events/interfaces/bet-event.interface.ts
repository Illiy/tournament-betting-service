/** Типы событий и routing key в RabbitMQ (§8.1). */
export const BET_EVENT_TYPES = ['bet.settled', 'bet.rollback'] as const;
export type BetEventType = (typeof BET_EVENT_TYPES)[number];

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
