import { ErrorCode } from '../../../apps/api/src/common/exceptions/error-codes';
import {
  assertCanRollback,
  assertCanSettle,
  assertNextVersion,
  assertSamePlayer,
  currentVersionOf,
  versionPosition,
} from '../../../apps/api/src/modules/bets/entities/bet-transitions';
import type { BetEntity } from '../../../apps/api/src/modules/bets/entities/bet.entity';
import { BetStatus } from '../../../apps/api/src/modules/bets/enums/bet-status.enum';
import { thrownBy } from '../../support/errors';

const BET_ID = '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01';
const PLAYER = '550e8400-e29b-41d4-a716-446655440000';
const OTHER_PLAYER = '550e8400-e29b-41d4-a716-446655440001';
const EVENT_ID = 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e';
const APPLIED_EVENT_ID = '9c31b7e3-56d0-4db6-9a20-6a8bdb9a0021';

function bet(status: BetStatus, betVersion: number): BetEntity {
  const settled = status !== BetStatus.PENDING;
  return {
    betId: BET_ID,
    playerId: PLAYER,
    currency: 'EUR',
    stake: '50.00000000',
    winAmount: '70.50000000',
    exchangeRateUsd: settled ? '1.0800000000' : null,
    rateConfigVersion: settled ? 'v1' : null,
    scoreAwarded: settled ? '76.140000' : null,
    status,
    betVersion,
    settledAt: settled ? new Date('2026-12-10T10:00:00.000Z') : null,
  };
}

function event(betVersion: number, playerId = PLAYER) {
  return { eventId: EVENT_ID, playerId, betVersion };
}

/** §27.2, §27.5: строгая последовательность версий и переходы PENDING → SETTLED → ROLLED_BACK. */
describe('bet transitions', () => {
  describe('current version', () => {
    it('is 0 for a bet that does not exist yet or exists only inside this transaction', () => {
      expect(currentVersionOf(null)).toBe(0);
      expect(currentVersionOf(bet(BetStatus.PENDING, 1))).toBe(0);
    });

    it('is the stored betVersion of an applied bet', () => {
      expect(currentVersionOf(bet(BetStatus.SETTLED, 1))).toBe(1);
      expect(currentVersionOf(bet(BetStatus.ROLLED_BACK, 2))).toBe(2);
    });
  });

  describe('version position', () => {
    it.each([
      [0, 1, 'next'],
      [1, 2, 'next'],
      [0, 2, 'gap'],
      [1, 5, 'gap'],
      [1, 1, 'same'],
      [2, 2, 'same'],
      [2, 1, 'stale'],
      [5, 3, 'stale'],
    ] as const)('current v%i, incoming v%i: %s', (current, incoming, position) => {
      expect(versionPosition(current, incoming)).toBe(position);
    });
  });

  describe('strict sequencing (only current + 1 is applied)', () => {
    it('accepts the next version', () => {
      expect(() => assertNextVersion(null, BET_ID, event(1))).not.toThrow();
      expect(() => assertNextVersion(bet(BetStatus.PENDING, 1), BET_ID, event(1))).not.toThrow();
      expect(() => assertNextVersion(bet(BetStatus.SETTLED, 1), BET_ID, event(2))).not.toThrow();
    });

    it.each([
      ['a rollback of an unknown bet published as v2 without v1', null, 2, 0],
      ['a settlement of a new bet with betVersion 2', bet(BetStatus.PENDING, 2), 2, 0],
      ['v3 after v1', bet(BetStatus.SETTLED, 1), 3, 1],
    ])('reports a gap for %s: retryable', (_case, current, incoming, applied) => {
      const error = thrownBy(() => assertNextVersion(current, BET_ID, event(incoming)));

      expect(error).toMatchObject({
        code: ErrorCode.BET_VERSION_GAP,
        category: 'retryable',
        details: {
          betId: BET_ID,
          appliedVersion: applied,
          expectedVersion: applied + 1,
          betVersion: incoming,
        },
      });
    });

    it('reports the same version applied by another event as a version conflict', () => {
      const error = thrownBy(() =>
        assertNextVersion(bet(BetStatus.SETTLED, 1), BET_ID, event(1), APPLIED_EVENT_ID),
      );

      expect(error).toMatchObject({
        code: ErrorCode.BET_VERSION_CONFLICT,
        category: 'conflict',
        details: {
          betId: BET_ID,
          betStatus: BetStatus.SETTLED,
          appliedVersion: 1,
          betVersion: 1,
          appliedEventId: APPLIED_EVENT_ID,
        },
      });
    });

    it.each([
      [BetStatus.ROLLED_BACK, 2, 1],
      [BetStatus.SETTLED, 3, 2],
    ])('reports an older version as stale: %s v%i, incoming v%i', (status, applied, incoming) => {
      const error = thrownBy(() =>
        assertNextVersion(bet(status, applied), BET_ID, event(incoming)),
      );

      expect(error).toMatchObject({
        code: ErrorCode.STALE_BET_VERSION,
        category: 'conflict',
        details: { appliedVersion: applied, betVersion: incoming },
      });
    });
  });

  describe('state transitions', () => {
    it('allows settlement only of a new (PENDING) bet', () => {
      expect(() => assertCanSettle(bet(BetStatus.PENDING, 1))).not.toThrow();
      expect(thrownBy(() => assertCanSettle(bet(BetStatus.SETTLED, 1)))).toMatchObject({
        code: ErrorCode.INVALID_STATE_TRANSITION,
        category: 'conflict',
        details: { betStatus: BetStatus.SETTLED, eventType: 'bet.settled' },
      });
    });

    it.each([BetStatus.PENDING, BetStatus.ROLLED_BACK])(
      'forbids a rollback of a %s bet',
      (status) => {
        expect(thrownBy(() => assertCanRollback(bet(status, 2)))).toMatchObject({
          code: ErrorCode.INVALID_STATE_TRANSITION,
          details: { betStatus: status, eventType: 'bet.rollback' },
        });
      },
    );

    it('allows a rollback of a SETTLED bet', () => {
      expect(() => assertCanRollback(bet(BetStatus.SETTLED, 1))).not.toThrow();
    });
  });

  describe('player', () => {
    it('must match the owner of an applied bet', () => {
      expect(
        thrownBy(() => assertSamePlayer(bet(BetStatus.SETTLED, 1), event(2, OTHER_PLAYER))),
      ).toMatchObject({
        code: ErrorCode.PLAYER_MISMATCH,
        details: { betPlayerId: PLAYER, eventPlayerId: OTHER_PLAYER },
      });
    });

    it('is not checked against the PENDING row created by this transaction', () => {
      expect(() =>
        assertSamePlayer(bet(BetStatus.PENDING, 1), event(1, OTHER_PLAYER)),
      ).not.toThrow();
    });
  });
});
