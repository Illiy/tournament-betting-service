import { Injectable } from '@nestjs/common';

import type { LeaderboardResponseDto } from './dto/leaderboard-response.dto';
import { LeaderboardRepository } from './leaderboard.repository';

@Injectable()
export class LeaderboardService {
  constructor(private readonly repository: LeaderboardRepository) {}

  async getLeaderboard(playerId: string): Promise<LeaderboardResponseDto> {
    const snapshot = await this.repository.snapshot(playerId);
    return {
      // Порядок детерминирован и уникален (очки DESC, UUID ASC), поэтому место — индекс + 1 (§10.4).
      top: snapshot.top.map((row, index) => ({
        rank: index + 1,
        playerId: row.playerId,
        score: row.score,
      })),
      currentPlayer: snapshot.currentPlayer,
    };
  }
}
