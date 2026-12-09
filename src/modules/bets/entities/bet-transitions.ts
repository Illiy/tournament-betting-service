import { ErrorCode } from '../../../common/exceptions/error-codes';
import { BusinessConflictError } from '../../../common/exceptions/event-processing.exceptions';
import { BetStatus } from '../enums/bet-status.enum';
import type { BetEntity } from './bet.entity';

/** Входные данные события, по которым проверяется переход состояния. */
export interface TransitionInput {
  playerId: string;
  eventVersion: number;
}

/**
 * Допустимые переходы состояния ставки (§5.3, §8.5, §21.3–21.4):
 *
 *   PENDING ──bet.settled──▶ SETTLED ──bet.rollback──▶ ROLLED_BACK
 *
 * Любое другое событие для ставки — конфликт бизнес-состояния: он не применяется
 * повторно и уходит в DLQ для разбора.
 */
export function assertCanSettle(bet: BetEntity, event: TransitionInput): void {
  if (bet.status === BetStatus.PENDING) {
    // Строка создана в этой же транзакции: ставка встречается впервые.
    return;
  }
  throw conflictFor(bet, event, 'bet.settled');
}

export function assertCanRollback(bet: BetEntity, event: TransitionInput): void {
  if (bet.playerId !== event.playerId) {
    throw playerMismatch(bet, event);
  }
  if (event.eventVersion <= bet.eventVersion) {
    throw staleVersion(bet, event);
  }
  if (bet.status !== BetStatus.SETTLED) {
    throw invalidTransition(bet, 'bet.rollback');
  }
}

/**
 * Пропущенные версии (например, settlement v1 → rollback v3) не блокируют
 * переход, но фиксируются в логе для последующего разбора (§8.5).
 */
export function versionGap(bet: BetEntity, event: TransitionInput): number {
  return Math.max(0, event.eventVersion - bet.eventVersion - 1);
}

function conflictFor(
  bet: BetEntity,
  event: TransitionInput,
  eventType: string,
): BusinessConflictError {
  if (bet.playerId !== event.playerId) {
    return playerMismatch(bet, event);
  }
  if (event.eventVersion <= bet.eventVersion) {
    return staleVersion(bet, event);
  }
  return invalidTransition(bet, eventType);
}

function playerMismatch(bet: BetEntity, event: TransitionInput): BusinessConflictError {
  return new BusinessConflictError(
    ErrorCode.PLAYER_MISMATCH,
    'Event playerId does not match the bet',
    {
      betId: bet.betId,
      betPlayerId: bet.playerId,
      eventPlayerId: event.playerId,
    },
  );
}

function staleVersion(bet: BetEntity, event: TransitionInput): BusinessConflictError {
  return new BusinessConflictError(
    ErrorCode.STALE_EVENT_VERSION,
    'Event version is not newer than the version already applied to the bet',
    {
      betId: bet.betId,
      betStatus: bet.status,
      appliedVersion: bet.eventVersion,
      eventVersion: event.eventVersion,
    },
  );
}

function invalidTransition(bet: BetEntity, eventType: string): BusinessConflictError {
  return new BusinessConflictError(
    ErrorCode.INVALID_STATE_TRANSITION,
    `Transition ${bet.status} -> ${eventType} is not allowed`,
    { betId: bet.betId, betStatus: bet.status, eventType },
  );
}
