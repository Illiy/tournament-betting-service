import { randomUUID } from 'node:crypto';

import type { PrismaService } from '../../apps/api/src/infrastructure/database/prisma.service';
import type {
  BetRollbackEvent,
  BetSettledEvent,
} from '../../apps/api/src/modules/events/interfaces/bet-event.interface';
import {
  BetEventProducer,
  type RollbackEventInput,
  type SettledEventInput,
} from '../../apps/api/src/modules/events/producers/bet-event.producer';
import { ensurePlayers } from './players';

/**
 * Событие bet.settled с разумными значениями по умолчанию: 25.50 USD чистого выигрыша,
 * betVersion 1, schemaVersion 1. playerId по умолчанию — новый UUID: игрока нужно
 * зарегистрировать (registerPlayersOf), иначе событие отклоняется с PLAYER_NOT_FOUND.
 */
export function settledEvent(overrides: Partial<SettledEventInput> = {}): BetSettledEvent {
  return BetEventProducer.settled({
    currency: 'USD',
    stake: '10.00',
    winAmount: '25.50',
    ...overrides,
  });
}

/** Событие bet.rollback для ставки из settlement (betVersion по умолчанию — 2). */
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

/**
 * Регистрирует игроков событий (PLAYER с нулевым счётом), если их ещё нет (§23.4, §27.3):
 * Worker не создаёт пользователей сам и отклоняет событие неизвестного игрока.
 */
export async function registerPlayersOf(
  prisma: PrismaService,
  ...events: Array<Pick<BetSettledEvent, 'playerId'>>
): Promise<void> {
  await ensurePlayers(prisma, ...new Set(events.map((event) => event.playerId)));
}

export { randomUUID as uuid };
