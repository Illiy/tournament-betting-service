import type { LeaderboardRepository } from '../../../src/modules/leaderboard/leaderboard.repository';
import { LeaderboardService } from '../../../src/modules/leaderboard/leaderboard.service';

const ME = '550e8400-e29b-41d4-a716-446655440000';

/** §10.2: форма ответа. Сортировку и позицию считает PostgreSQL (integration-тесты). */
describe('LeaderboardService', () => {
  function service(snapshot: Awaited<ReturnType<LeaderboardRepository['snapshot']>>) {
    const repository = { snapshot: jest.fn().mockResolvedValue(snapshot) };
    return {
      service: new LeaderboardService(repository as unknown as LeaderboardRepository),
      repository,
    };
  }

  it('numbers the top in the order returned by the database', async () => {
    const { service: leaderboard, repository } = service({
      top: [
        { playerId: '550e8400-e29b-41d4-a716-446655440001', score: '15240.500000' },
        { playerId: '550e8400-e29b-41d4-a716-446655440002', score: '12800.000000' },
      ],
      currentPlayer: { playerId: ME, rank: 124, score: '1200.000000' },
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

  it('returns the empty form from §10.2 for a player without a record', async () => {
    const { service: leaderboard } = service({ top: [], currentPlayer: null });

    await expect(leaderboard.getLeaderboard(ME)).resolves.toEqual({ top: [], currentPlayer: null });
  });
});
