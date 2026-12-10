import { ErrorCode } from '../../../common/exceptions/error-codes';
import {
  BetVersionGapError,
  BusinessConflictError,
} from '../../../common/exceptions/event-processing.exceptions';
import { BetStatus } from '../enums/bet-status.enum';
import type { BetEntity } from './bet.entity';

/** Входные данные события, по которым проверяются последовательность и переход состояния. */
export interface TransitionInput {
  eventId: string;
  playerId: string;
  betVersion: number;
}

/**
 * Положение события в последовательности версий ставки (§27.5):
 * - `next` — betVersion = current + 1, событие можно применять;
 * - `gap` — пропущена предыдущая версия (betVersion > current + 1): ограниченный retry;
 * - `same` — эта версия уже применена другим событием: конфликт версий;
 * - `stale` — версия старше уже применённой: устаревшее событие.
 */
export type VersionPosition = 'next' | 'gap' | 'same' | 'stale';

/**
 * Текущая версия ставки. PENDING существует только внутри транзакции settlement, которая её
 * создала (§21.3): для последовательности это «ставки ещё нет», версия 0.
 */
export function currentVersionOf(bet: BetEntity | null): number {
  return bet === null || bet.status === BetStatus.PENDING ? 0 : bet.betVersion;
}

export function versionPosition(currentVersion: number, betVersion: number): VersionPosition {
  if (betVersion === currentVersion + 1) {
    return 'next';
  }
  if (betVersion > currentVersion + 1) {
    return 'gap';
  }
  return betVersion === currentVersion ? 'same' : 'stale';
}

/**
 * Допустимые переходы состояния ставки (§27.2):
 *
 *   (нет ставки) ──bet.settled v1──▶ SETTLED ──bet.rollback v2──▶ ROLLED_BACK
 *
 * Проверки выполняются под блокировкой строки ставки, в порядке:
 * 1. playerId события совпадает с владельцем существующей ставки — иначе PLAYER_MISMATCH;
 * 2. betVersion = current + 1 — иначе BET_VERSION_GAP (retry), BET_VERSION_CONFLICT или
 *    STALE_BET_VERSION (DLQ);
 * 3. переход допустим из текущего статуса — иначе INVALID_STATE_TRANSITION.
 *
 * Конфликт не применяется повторно и уходит в DLQ для разбора.
 */
export function assertSamePlayer(bet: BetEntity, event: TransitionInput): void {
  if (bet.status !== BetStatus.PENDING && bet.playerId !== event.playerId) {
    throw new BusinessConflictError(
      ErrorCode.PLAYER_MISMATCH,
      'Event playerId does not match the bet',
      { betId: bet.betId, betPlayerId: bet.playerId, eventPlayerId: event.playerId },
    );
  }
}

/**
 * Следующая ли версия. Для `same` вызывающий код передаёт eventId события, которое уже
 * применило эту версию (диагностика); его может не быть, если строка inbox недоступна.
 */
export function assertNextVersion(
  bet: BetEntity | null,
  betId: string,
  event: TransitionInput,
  appliedEventId?: string | null,
): void {
  const currentVersion = currentVersionOf(bet);
  switch (versionPosition(currentVersion, event.betVersion)) {
    case 'next':
      return;
    case 'gap':
      throw new BetVersionGapError(betId, currentVersion, event.betVersion);
    case 'same':
      throw new BusinessConflictError(
        ErrorCode.BET_VERSION_CONFLICT,
        'This version of the bet has already been applied by another event',
        {
          betId,
          betStatus: bet?.status,
          appliedVersion: currentVersion,
          betVersion: event.betVersion,
          ...(appliedEventId ? { appliedEventId } : {}),
        },
      );
    case 'stale':
      throw new BusinessConflictError(
        ErrorCode.STALE_BET_VERSION,
        'Event version is older than the version already applied to the bet',
        {
          betId,
          betStatus: bet?.status,
          appliedVersion: currentVersion,
          betVersion: event.betVersion,
        },
      );
  }
}

/** Settlement допустим только для новой ставки (строка PENDING создана этой транзакцией). */
export function assertCanSettle(bet: BetEntity): void {
  if (bet.status !== BetStatus.PENDING) {
    throw invalidTransition(bet, 'bet.settled');
  }
}

/** Rollback допустим только из SETTLED. */
export function assertCanRollback(bet: BetEntity): void {
  if (bet.status !== BetStatus.SETTLED) {
    throw invalidTransition(bet, 'bet.rollback');
  }
}

function invalidTransition(bet: BetEntity, eventType: string): BusinessConflictError {
  return new BusinessConflictError(
    ErrorCode.INVALID_STATE_TRANSITION,
    `Transition ${bet.status} -> ${eventType} is not allowed`,
    { betId: bet.betId, betStatus: bet.status, eventType },
  );
}
