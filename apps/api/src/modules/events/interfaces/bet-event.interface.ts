/** Типы событий и routing key в RabbitMQ (§8.1). */
export const BET_EVENT_TYPES = ['bet.settled', 'bet.rollback'] as const;
export type BetEventType = (typeof BET_EVENT_TYPES)[number];

export function isBetEventType(value: unknown): value is BetEventType {
  return value === 'bet.settled' || value === 'bet.rollback';
}

/** Поддерживаемые версии JSON-схемы события (§26.2, §27.1). */
export const SUPPORTED_SCHEMA_VERSIONS: readonly number[] = [1];

/**
 * Поля, которыми расширен исходный формат события из задания (§5.1, §27.1). Хотя бы одно из них
 * в payload — расширенный формат; тогда обязательны все.
 */
export const ENVELOPE_FIELDS = [
  'eventId',
  'eventType',
  'schemaVersion',
  'betVersion',
  'occurredAt',
] as const;

/** Наибольшее значение INTEGER PostgreSQL: betVersion и schemaVersion хранятся в INTEGER. */
export const MAX_INT32 = 2_147_483_647;

/** Метаданные события (§5.1, §27.1). */
export interface BetEventEnvelope {
  /** Уникальный идентификатор экземпляра события (ключ inbox). */
  eventId: string;
  eventType: BetEventType;
  /**
   * Версия JSON-схемы. `null` — исходный формат задания без schemaVersion
   * (в processed_events.schema_version записывается NULL).
   */
  schemaVersion: number | null;
  /** Порядковый номер бизнес-события ставки: 1 — settlement, 2 — rollback (§27.5). */
  betVersion: number;
  occurredAt: string;
}

export interface BetSettledEvent extends BetEventEnvelope {
  eventType: 'bet.settled';
  betId: string;
  playerId: string;
  currency: string;
  /** Десятичная строка, строго больше нуля. */
  stake: string;
  /** Чистый выигрыш (net winnings) без возвращённой ставки, десятичная строка >= 0 (§5.1). */
  winAmount: string;
  settledAt: string;
}

export interface BetRollbackEvent extends BetEventEnvelope {
  eventType: 'bet.rollback';
  betId: string;
  playerId: string;
}

export type BetEvent = BetSettledEvent | BetRollbackEvent;
