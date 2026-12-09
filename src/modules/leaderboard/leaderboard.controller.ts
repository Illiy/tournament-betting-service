import { Controller, Get, UseInterceptors } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';

import { PlayerId } from '../../common/decorators/player-id.decorator';
import { LeaderboardMetricsInterceptor } from '../../common/interceptors/leaderboard-metrics.interceptor';
import { PLAYER_ID_HEADER } from '../../common/pipes/player-id-header.pipe';
import { ErrorResponseDto, LeaderboardResponseDto } from './dto/leaderboard-response.dto';
import { LeaderboardService } from './leaderboard.service';

@ApiTags('Leaderboard')
@Controller({ path: 'leaderboard', version: '1' })
@UseInterceptors(LeaderboardMetricsInterceptor)
export class LeaderboardController {
  constructor(private readonly leaderboard: LeaderboardService) {}

  @Get()
  @ApiOperation({
    summary: 'Топ-100 игроков и позиция текущего игрока',
    description:
      'Сортировка: очки по убыванию, при равных очках — UUID игрока по возрастанию. ' +
      'Ранг уникален для каждого игрока. Очки передаются строками с 6 знаками после точки.',
  })
  @ApiHeader({
    name: PLAYER_ID_HEADER,
    required: true,
    description: 'UUID игрока, для которого вычисляется позиция',
    schema: { type: 'string', format: 'uuid', example: '550e8400-e29b-41d4-a716-446655440000' },
  })
  @ApiOkResponse({ type: LeaderboardResponseDto })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description: 'X-Player-Id отсутствует или не UUID',
  })
  @ApiServiceUnavailableResponse({ type: ErrorResponseDto, description: 'PostgreSQL недоступен' })
  @ApiInternalServerErrorResponse({ type: ErrorResponseDto })
  async getLeaderboard(@PlayerId() playerId: string): Promise<LeaderboardResponseDto> {
    return this.leaderboard.getLeaderboard(playerId);
  }
}
