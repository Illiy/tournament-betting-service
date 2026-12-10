import type { TransactionClient } from '../../apps/api/src/infrastructure/database/transaction-runner.service';
import { sqlStateOf } from '../../apps/api/src/infrastructure/database/database-errors';
import { ApiException } from '../../apps/api/src/common/filters/api-exception';
import { countRows, playerScore, resetDatabase } from '../support/database';
import { rollbackEvent, settledEvent, uuid } from '../support/events';
import { metricValue } from '../support/metrics';
import { createTestUser } from '../support/players';
import {
  createIntegrationContext,
  failureOf,
  type IntegrationContext,
} from '../support/integration';

/**
 * §10, §12.4, §30: топ-100, позиция игрока, tie-break по UUID, согласованный снимок обеих
 * частей ответа; в рейтинге все игроки (PLAYER), включая игроков с 0 очков, и только они.
 */
describe('Leaderboard on PostgreSQL', () => {
  let ctx: IntegrationContext;

  beforeAll(async () => {
    ctx = await createIntegrationContext();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
  });

  /** Регистрирует по игроку на каждую сумму выигрыша в USD (= очки) и начисляет её. */
  async function seedPlayers(scores: string[]): Promise<string[]> {
    const events = scores.map((winAmount) => settledEvent({ playerId: uuid(), winAmount }));
    for (let i = 0; i < events.length; i += 10) {
      const chunk = events.slice(i, i + 10);
      await Promise.all(chunk.map((event) => createTestUser(ctx.prisma, { id: event.playerId })));
      await Promise.all(chunk.map((event) => ctx.settled.handle(event)));
    }
    return events.map((event) => event.playerId);
  }

  /** Порядок PostgreSQL для uuid — побайтовый, он совпадает со строковым порядком в нижнем регистре. */
  const byUuid = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  it('returns an empty top and currentPlayer: null for an unknown user', async () => {
    await expect(ctx.leaderboard.getLeaderboard(uuid())).resolves.toEqual({
      top: [],
      currentPlayer: null,
    });
  });

  it('shows a newly registered player without bets with score 0 and a rank', async () => {
    const [leader] = await seedPlayers(['10.00']);
    const newcomer = await createTestUser(ctx.prisma);

    await expect(ctx.leaderboard.getLeaderboard(newcomer)).resolves.toEqual({
      top: [
        { rank: 1, playerId: leader, score: '10.000000' },
        { rank: 2, playerId: newcomer, score: '0.000000' },
      ],
      currentPlayer: { playerId: newcomer, rank: 2, score: '0.000000' },
    });
  });

  it('ranks a player whose only bet was lost (winAmount 0) with score 0', async () => {
    const [leader] = await seedPlayers(['5.00']);
    const loser = await createTestUser(ctx.prisma);
    await ctx.settled.handle(settledEvent({ playerId: loser, stake: '50.00', winAmount: '0' }));

    const response = await ctx.leaderboard.getLeaderboard(loser);

    expect(await playerScore(ctx.prisma, loser)).toBe('0.000000');
    expect(response.top).toEqual([
      { rank: 1, playerId: leader, score: '5.000000' },
      { rank: 2, playerId: loser, score: '0.000000' },
    ]);
    expect(response.currentPlayer).toEqual({ playerId: loser, rank: 2, score: '0.000000' });
  });

  it('keeps a player whose only bet was rolled back in the ranking with score 0', async () => {
    const [ahead] = await seedPlayers(['1.00']);
    const player = await createTestUser(ctx.prisma);
    const settled = settledEvent({ playerId: player, winAmount: '25.50' });
    await ctx.settled.handle(settled);
    await ctx.rollback.handle(rollbackEvent(settled));

    // Запись в player_scores остаётся (§6.3): игрок не «без записи», его счёт 0.
    const response = await ctx.leaderboard.getLeaderboard(player);

    expect(await playerScore(ctx.prisma, player)).toBe('0.000000');
    expect(response.top).toEqual([
      { rank: 1, playerId: ahead, score: '1.000000' },
      { rank: 2, playerId: player, score: '0.000000' },
    ]);
    expect(response.currentPlayer).toEqual({ playerId: player, rank: 2, score: '0.000000' });
  });

  it('keeps administrators out of the ranking and gives them currentPlayer: null', async () => {
    const [player] = await seedPlayers(['3.00']);
    const admin = await createTestUser(ctx.prisma, { role: 'ADMIN' });
    // Даже ошибочная строка рейтинга администратора не попадает ни в топ, ни в позиции игроков.
    await ctx.prisma.$executeRaw`
      INSERT INTO player_scores (player_id, total_score, updated_at)
      VALUES (${admin}::uuid, 1000, NOW())
    `;

    await expect(ctx.leaderboard.getLeaderboard(admin)).resolves.toEqual({
      top: [{ rank: 1, playerId: player, score: '3.000000' }],
      currentPlayer: null,
    });
    await expect(ctx.leaderboard.getLeaderboard(player as string)).resolves.toMatchObject({
      currentPlayer: { playerId: player, rank: 1, score: '3.000000' },
    });
  });

  it('keeps a blocked player in the ranking', async () => {
    const blocked = await createTestUser(ctx.prisma, { status: 'BLOCKED' });

    await expect(ctx.leaderboard.getLeaderboard(blocked)).resolves.toEqual({
      top: [{ rank: 1, playerId: blocked, score: '0.000000' }],
      currentPlayer: { playerId: blocked, rank: 1, score: '0.000000' },
    });
  });

  it('fails with DATA_INTEGRITY_ERROR for a player without a score row', async () => {
    const player = await createTestUser(ctx.prisma);
    await ctx.prisma.$executeRaw`DELETE FROM player_scores WHERE player_id = ${player}::uuid`;
    ctx.logs.clear();

    const error = await failureOf(ctx.leaderboard.getLeaderboard(player));

    expect(error).toBeInstanceOf(ApiException);
    expect((error as ApiException).getStatus()).toBe(500);
    expect((error as ApiException).code).toBe('DATA_INTEGRITY_ERROR');
    expect(ctx.logs.withMessage('Player has no player_scores row')).toEqual([
      expect.objectContaining({ level: 'error', playerId: player }),
    ]);
  });

  it('returns only the first 100 of more than 100 players', async () => {
    // 130 игроков с очками 1 … 130.
    const players = await seedPlayers(Array.from({ length: 130 }, (_, i) => `${i + 1}`));
    const lowest = players[0] as string;
    const highest = players[129] as string;

    const response = await ctx.leaderboard.getLeaderboard(lowest);

    expect(response.top).toHaveLength(100);
    expect(response.top.map((entry) => entry.rank)).toEqual(
      Array.from({ length: 100 }, (_, i) => i + 1),
    );
    expect(response.top[0]).toEqual({ rank: 1, playerId: highest, score: '130.000000' });
    expect(response.top[99]).toEqual({ rank: 100, playerId: players[30], score: '31.000000' });
    expect(response.currentPlayer).toEqual({ playerId: lowest, rank: 130, score: '1.000000' });
  });

  it('orders equal scores by playerId ascending and ranks them uniquely', async () => {
    const [leader] = await seedPlayers(['60.00']);
    const tied = await seedPlayers(['50.00', '50.00', '50.00', '50.00']);
    const [last] = await seedPlayers(['40.00']);
    const tiedInOrder = [...tied].sort(byUuid);

    const response = await ctx.leaderboard.getLeaderboard(tiedInOrder[2] as string);

    expect(response.top).toEqual([
      { rank: 1, playerId: leader, score: '60.000000' },
      ...tiedInOrder.map((playerId, i) => ({ rank: i + 2, playerId, score: '50.000000' })),
      { rank: 6, playerId: last, score: '40.000000' },
    ]);
    expect(response.currentPlayer).toEqual({
      playerId: tiedInOrder[2],
      rank: 4,
      score: '50.000000',
    });
  });

  it('gives every player in the top the same rank in currentPlayer', async () => {
    // Повторяющиеся суммы создают группы равных очков.
    const players = await seedPlayers(Array.from({ length: 40 }, (_, i) => `${(i % 7) + 1}.5`));

    const { top } = await ctx.leaderboard.getLeaderboard(uuid());
    expect(top).toHaveLength(40);
    for (const entry of top) {
      const { currentPlayer } = await ctx.leaderboard.getLeaderboard(entry.playerId);
      expect(currentPlayer).toEqual({
        playerId: entry.playerId,
        rank: entry.rank,
        score: entry.score,
      });
    }
    expect(new Set(top.map((entry) => entry.playerId))).toEqual(new Set(players));
  });

  it('ranks a player outside the top 100 among equal scores by playerId', async () => {
    await seedPlayers(Array.from({ length: 100 }, () => '1000.00'));
    const tail = await seedPlayers(['5.00', '5.00', '5.00']);
    const tailInOrder = [...tail].sort(byUuid);

    const response = await ctx.leaderboard.getLeaderboard(tailInOrder[1] as string);

    expect(response.top).toHaveLength(100);
    expect(response.top.every((entry) => entry.score === '1000.000000')).toBe(true);
    expect(response.currentPlayer).toEqual({
      playerId: tailInOrder[1],
      rank: 102,
      score: '5.000000',
    });
  });

  describe('snapshot', () => {
    const countScores = async (tx: TransactionClient): Promise<number> => {
      const rows = await tx.$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS count FROM player_scores
      `;
      return rows[0]?.count ?? 0;
    };

    it('reads all queries of the answer from one REPEATABLE READ snapshot', async () => {
      await seedPlayers(['1.00']);

      const counts = await ctx.transactions.readSnapshot('test.snapshot', async (tx) => {
        const before = await countScores(tx);
        // Другая транзакция фиксирует регистрацию игрока между двумя запросами снимка.
        await createTestUser(ctx.prisma);
        const after = await countScores(tx);
        return [before, after];
      });

      expect(counts).toEqual([1, 1]);
      expect(await countRows(ctx.prisma, 'player_scores')).toBe(2);
    });

    it('is read-only', async () => {
      const error = await failureOf(
        ctx.transactions.readSnapshot(
          'test.readonly',
          (tx) => tx.$executeRaw`UPDATE player_scores SET total_score = total_score + 1`,
        ),
      );

      expect(sqlStateOf(error)).toBe('25006'); // read_only_sql_transaction
    });

    it('is the transaction the leaderboard uses', async () => {
      const metricsBefore = await ctx.metrics();
      const commitsBefore =
        metricValue(metricsBefore, 'database_transaction_duration_seconds_count', {
          operation: 'leaderboard',
          outcome: 'commit',
        }) ?? 0;

      await ctx.leaderboard.getLeaderboard(uuid());

      expect(
        metricValue(await ctx.metrics(), 'database_transaction_duration_seconds_count', {
          operation: 'leaderboard',
          outcome: 'commit',
        }),
      ).toBe(commitsBefore + 1);
    });
  });
});
