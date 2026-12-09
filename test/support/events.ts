import { randomUUID } from 'node:crypto';

import type {
  BetRollbackEvent,
  BetSettledEvent,
} from '../../src/modules/events/interfaces/bet-event.interface';
import {
  BetEventProducer,
  type RollbackEventInput,
  type SettledEventInput,
} from '../../src/modules/events/producers/bet-event.producer';

/** Событие bet.settled с разумными значениями по умолчанию: 25.50 USD выигрыша. */
export function settledEvent(overrides: Partial<SettledEventInput> = {}): BetSettledEvent {
  return BetEventProducer.settled({
    currency: 'USD',
    stake: '10.00',
    winAmount: '25.50',
    ...overrides,
  });
}

/** Событие bet.rollback для ставки из settlement (версия по умолчанию — 2). */
export function rollbackEvent(
  settled: Pick<BetSettledEvent, 'betId' | 'playerId'>,
  overrides: Partial<RollbackEventInput> = {},
): BetRollbackEvent {
  return BetEventProducer.rollback({
    betId: settled.betId,
    playerId: settled.playerId,
    ...overrides,
  });
}

export { randomUUID as uuid };
