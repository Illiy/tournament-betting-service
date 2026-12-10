import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { ApiErrorCode, ApiException } from '../../common/filters/api-exception';
import type { LeaderboardResponseDto } from './dto/leaderboard-response.dto';
import { LeaderboardRepository } from './leaderboard.repository';

@Injectable()
export class LeaderboardService {
  constructor(
    private readonly repository: LeaderboardRepository,
    @InjectPinoLogger(LeaderboardService.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * Рейтинг для пользователя `userId` (sub access token, §10.1). Игрок без строки
   * player_scores — нарушение целостности: 500 DATA_INTEGRITY_ERROR, а не тихий null.
   */
  async getLeaderboard(userId: string): Promise<LeaderboardResponseDto> {
    const snapshot = await this.repository.snapshot(userId);
    const { viewer } = snapshot;

    if (viewer.kind === 'missing-score') {
      this.logger.error(
        { errorCode: ApiErrorCode.DATA_INTEGRITY_ERROR, playerId: viewer.playerId },
        'Player has no player_scores row',
      );
      throw new ApiException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        ApiErrorCode.DATA_INTEGRITY_ERROR,
        'Internal server error',
      );
    }

    return {
      // Порядок детерминирован и уникален (очки DESC, UUID ASC), поэтому место — индекс + 1 (§10.4).
      top: snapshot.top.map((row, index) => ({
        rank: index + 1,
        playerId: row.playerId,
        score: row.score,
      })),
      currentPlayer: viewer.kind === 'player' ? viewer.standing : null,
    };
  }
}
