import { ErrorCode } from '../../../src/common/exceptions/error-codes';
import {
  assertCanRollback,
  assertCanSettle,
  versionGap,
} from '../../../src/modules/bets/entities/bet-transitions';
import type { BetEntity } from '../../../src/modules/bets/entities/bet.entity';
import { BetStatus } from '../../../src/modules/bets/enums/bet-status.enum';
import { thrownBy } from '../../support/errors';

const PLAYER = '550e8400-e29b-41d4-a716-446655440000';
const OTHER_PLAYER = '550e8400-e29b-41d4-a716-446655440001';

function bet(status: BetStatus, eventVersion: number): BetEntity {
  const settled = status !== BetStatus.PENDING;
  return {
    betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
    playerId: PLAYER,
    currency: 'EUR',
    stake: '50.00000000',
    winAmount: '100.00000000',
    exchangeRateUsd: settled ? '1.0800000000' : null,
    scoreAwarded: settled ? '108.000000' : null,
    status,
    eventVersion,
    settledAt: settled ? new Date('2026-12-10T10:00:00.000Z') : null,
  };
}

/** §5.3, §8.5, §12.1: PENDING → SETTLED → ROLLED_BACK, остальное — конфликт. */
describe('bet state transitions', () => {
  describe('settlement', () => {
    it('is allowed only for a new (PENDING) bet', () => {
      expect(() =>
        assertCanSettle(bet(BetStatus.PENDING, 1), { playerId: PLAYER, eventVersion: 1 }),
      ).not.toThrow();
    });

    it.each([
      [BetStatus.SETTLED, 1, 1, ErrorCode.STALE_EVENT_VERSION],
      [BetStatus.SETTLED, 1, 2, ErrorCode.INVALID_STATE_TRANSITION],
      [BetStatus.ROLLED_BACK, 2, 2, ErrorCode.STALE_EVENT_VERSION],
      [BetStatus.ROLLED_BACK, 2, 3, ErrorCode.INVALID_STATE_TRANSITION],
    ])('of a %s bet (v%i) by an event v%i is %s', (status, applied, incoming, code) => {
      const error = thrownBy(() =>
        assertCanSettle(bet(status, applied), { playerId: PLAYER, eventVersion: incoming }),
      );
      expect(error).toMatchObject({ code, category: 'conflict' });
    });

    it('of a settled bet for another player is a player mismatch', () => {
      const error = thrownBy(() =>
        assertCanSettle(bet(BetStatus.SETTLED, 1), { playerId: OTHER_PLAYER, eventVersion: 2 }),
      );
      expect(error).toMatchObject({
        code: ErrorCode.PLAYER_MISMATCH,
        details: { betPlayerId: PLAYER, eventPlayerId: OTHER_PLAYER },
      });
    });
  });

  describe('rollback', () => {
    it('is allowed for a SETTLED bet with a newer version', () => {
      expect(() =>
        assertCanRollback(bet(BetStatus.SETTLED, 1), { playerId: PLAYER, eventVersion: 2 }),
      ).not.toThrow();
    });

    it.each([
      [BetStatus.SETTLED, 1, 1, ErrorCode.STALE_EVENT_VERSION],
      [BetStatus.ROLLED_BACK, 2, 2, ErrorCode.STALE_EVENT_VERSION],
      [BetStatus.ROLLED_BACK, 2, 3, ErrorCode.INVALID_STATE_TRANSITION],
      [BetStatus.PENDING, 1, 2, ErrorCode.INVALID_STATE_TRANSITION],
    ])('of a %s bet (v%i) by an event v%i is %s', (status, applied, incoming, code) => {
      const error = thrownBy(() =>
        assertCanRollback(bet(status, applied), { playerId: PLAYER, eventVersion: incoming }),
      );
      expect(error).toMatchObject({ code, category: 'conflict' });
    });

    it('for another player is a player mismatch, checked first', () => {
      const error = thrownBy(() =>
        assertCanRollback(bet(BetStatus.ROLLED_BACK, 2), {
          playerId: OTHER_PLAYER,
          eventVersion: 1,
        }),
      );
      expect(error).toMatchObject({ code: ErrorCode.PLAYER_MISMATCH });
    });
  });

  describe('version gap', () => {
    it.each([
      [1, 2, 0],
      [1, 3, 1],
      [1, 7, 5],
      [3, 2, 0],
    ])('applied v%i, incoming v%i: %i missing versions', (applied, incoming, gap) => {
      expect(
        versionGap(bet(BetStatus.SETTLED, applied), { playerId: PLAYER, eventVersion: incoming }),
      ).toBe(gap);
    });
  });
});
