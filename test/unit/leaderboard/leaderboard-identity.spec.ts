import { ApiException } from '../../../apps/api/src/common/filters/api-exception';
import type { AuthenticatedUser } from '../../../apps/api/src/common/guards/authenticated-user';
import { resolveLeaderboardViewer } from '../../../apps/api/src/modules/leaderboard/leaderboard-identity';

const PLAYER: AuthenticatedUser = {
  id: '550e8400-e29b-41d4-a716-446655440000',
  role: 'PLAYER',
  tokenId: 'jti-1',
  sessionId: '550e8400-e29b-41d4-a716-446655440099',
};
const OTHER = '550e8400-e29b-41d4-a716-446655440001';

function errorOf(action: () => unknown): ApiException {
  try {
    action();
  } catch (error) {
    if (error instanceof ApiException) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected an ApiException');
}

/** §10.1, §23.10: identity — только JWT sub; X-Player-Id лишь сверяется с ним. */
describe('resolveLeaderboardViewer', () => {
  it('uses the token subject when the header is absent', () => {
    expect(resolveLeaderboardViewer(PLAYER, undefined, false)).toBe(PLAYER.id);
  });

  it('accepts a header equal to the token subject', () => {
    expect(resolveLeaderboardViewer(PLAYER, PLAYER.id, false)).toBe(PLAYER.id);
    expect(resolveLeaderboardViewer(PLAYER, PLAYER.id, true)).toBe(PLAYER.id);
  });

  it('rejects a spoofed X-Player-Id with 403 PLAYER_ID_MISMATCH', () => {
    const error = errorOf(() => resolveLeaderboardViewer(PLAYER, OTHER, false));

    expect(error.getStatus()).toBe(403);
    expect(error.code).toBe('PLAYER_ID_MISMATCH');
  });

  it('does not let an administrator read another player through the header', () => {
    const admin: AuthenticatedUser = { ...PLAYER, role: 'ADMIN' };

    expect(errorOf(() => resolveLeaderboardViewer(admin, OTHER, false)).code).toBe(
      'PLAYER_ID_MISMATCH',
    );
  });

  it('takes the viewer from the header in the test mode (no user from a token)', () => {
    expect(resolveLeaderboardViewer(undefined, OTHER, false)).toBe(OTHER);
    expect(resolveLeaderboardViewer(undefined, OTHER, true)).toBe(OTHER);
  });

  it('answers 401 without a user and without the header', () => {
    const error = errorOf(() => resolveLeaderboardViewer(undefined, undefined, false));

    expect(error.getStatus()).toBe(401);
    expect(error.code).toBe('AUTHENTICATION_REQUIRED');
  });

  it('requires the header when LEADERBOARD_REQUIRE_PLAYER_HEADER is on', () => {
    const error = errorOf(() => resolveLeaderboardViewer(PLAYER, undefined, true));

    expect(error.getStatus()).toBe(400);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details).toEqual([{ field: 'X-Player-Id', reason: 'REQUIRED' }]);
  });
});
