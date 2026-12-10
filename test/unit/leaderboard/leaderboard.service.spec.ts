import type { PinoLogger } from 'nestjs-pino';

import { ApiException } from '../../../apps/api/src/common/filters/api-exception';
import type {
  LeaderboardRepository,
  LeaderboardSnapshot,
} from '../../../apps/api/src/modules/leaderboard/leaderboard.repository';
import { LeaderboardService } from '../../../apps/api/src/modules/leaderboard/leaderboard.service';

const ME = '550e8400-e29b-41d4-a716-446655440000';

/** §10.2, §30: форма ответа. Сортировку и позицию считает PostgreSQL (integration-тесты). */
describe('LeaderboardService', () => {
  function create(snapshot: LeaderboardSnapshot) {
    const repository = { snapshot: jest.fn().mockResolvedValue(snapshot) };
    const logger = { error: jest.fn() };
    return {
      leaderboard: new LeaderboardService(
        repository as unknown as LeaderboardRepository,
        logger as unknown as PinoLogger,
      ),
      repository,
      logger,
    };
  }

  it('numbers the top in the order returned by the database', async () => {
    const { leaderboard, repository } = create({
      top: [
        { playerId: '550e8400-e29b-41d4-a716-446655440001', score: '15240.500000' },
        { playerId: '550e8400-e29b-41d4-a716-446655440002', score: '12800.000000' },
      ],
      viewer: { kind: 'player', standing: { playerId: ME, rank: 124, score: '1200.000000' } },
    });

    await expect(leaderboard.getLeaderboard(ME)).resolves.toEqual({
      top: [
        { rank: 1, playerId: '550e8400-e29b-41d4-a716-446655440001', score: '15240.500000' },
        { rank: 2, playerId: '550e8400-e29b-41d4-a716-446655440002', score: '12800.000000' },
      ],
      currentPlayer: { playerId: ME, rank: 124, score: '1200.000000' },
    });
    expect(repository.snapshot).toHaveBeenCalledWith(ME);
  });

  it('returns a zero-score player with a rank, not null', async () => {
    const { leaderboard } = create({
      top: [{ playerId: ME, score: '0.000000' }],
      viewer: { kind: 'player', standing: { playerId: ME, rank: 1, score: '0.000000' } },
    });

    await expect(leaderboard.getLeaderboard(ME)).resolves.toEqual({
      top: [{ rank: 1, playerId: ME, score: '0.000000' }],
      currentPlayer: { playerId: ME, rank: 1, score: '0.000000' },
    });
  });

  it.each(['not-player', 'unknown'] as const)(
    'returns currentPlayer null for a %s viewer',
    async (kind) => {
      const { leaderboard } = create({ top: [], viewer: { kind } });

      await expect(leaderboard.getLeaderboard(ME)).resolves.toEqual({
        top: [],
        currentPlayer: null,
      });
    },
  );

  it('fails with 500 DATA_INTEGRITY_ERROR for a player without a score row', async () => {
    const { leaderboard, logger } = create({
      top: [],
      viewer: { kind: 'missing-score', playerId: ME },
    });

    const error = await leaderboard.getLeaderboard(ME).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ApiException);
    expect((error as ApiException).getStatus()).toBe(500);
    expect((error as ApiException).code).toBe('DATA_INTEGRITY_ERROR');
    expect((error as ApiException).message).toBe('Internal server error');
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 'DATA_INTEGRITY_ERROR', playerId: ME }),
      'Player has no player_scores row',
    );
  });
});
