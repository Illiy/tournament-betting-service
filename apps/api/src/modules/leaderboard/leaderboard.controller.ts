import { Controller, Get, Inject, UseInterceptors } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { OptionalCurrentUser } from '../../common/decorators/current-user.decorator';
import { PlayerHeaderTestMode } from '../../common/decorators/player-header-test-mode.decorator';
import { PlayerIdHeader } from '../../common/decorators/player-id.decorator';
import { ApiErrorResponseDto } from '../../common/filters/api-exception';
import type { AuthenticatedUser } from '../../common/guards/authenticated-user';
import { LeaderboardMetricsInterceptor } from '../../common/interceptors/leaderboard-metrics.interceptor';
import { PLAYER_ID_HEADER } from '../../common/pipes/player-id-header.pipe';
import { appConfig } from '../../config/configuration';
import { LeaderboardResponseDto } from './dto/leaderboard-response.dto';
import { resolveLeaderboardViewer } from './leaderboard-identity';
import { LeaderboardService } from './leaderboard.service';

@ApiTags('Leaderboard')
@ApiBearerAuth()
@Controller({ path: 'leaderboard', version: '1' })
@UseInterceptors(LeaderboardMetricsInterceptor)
export class LeaderboardController {
  constructor(
    private readonly leaderboard: LeaderboardService,
    @Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>,
  ) {}

  @Get()
  @PlayerHeaderTestMode()
  @ApiOperation({
    summary: 'Топ-100 игроков и позиция текущего игрока',
    description:
      'Требует access token: текущий игрок определяется по sub токена. В рейтинге все ' +
      'игроки (роль PLAYER), в том числе с 0 очков. Сортировка: очки по убыванию, при ' +
      'равных очках — UUID игрока по возрастанию. Ранг уникален. Очки — строки с 6 знаками ' +
      'после точки. В тестовом режиме LEADERBOARD_PLAYER_HEADER_TEST_MODE (не в production) ' +
      'запрос без токена с X-Player-Id возвращает позицию игрока из заголовка.',
  })
  @ApiHeader({
    name: PLAYER_ID_HEADER,
    required: false,
    description:
      'Совместимость с исходным контрактом: если передан, обязан совпадать с sub access token ' +
      '(иначе 403 PLAYER_ID_MISMATCH). Обязателен при LEADERBOARD_REQUIRE_PLAYER_HEADER=true. ' +
      'В тестовом режиме LEADERBOARD_PLAYER_HEADER_TEST_MODE без токена — сам определяет игрока.',
    schema: { type: 'string', format: 'uuid', example: '550e8400-e29b-41d4-a716-446655440000' },
  })
  @ApiOkResponse({ type: LeaderboardResponseDto })
  @ApiBadRequestResponse({
    type: ApiErrorResponseDto,
    description: 'X-Player-Id не UUID (или отсутствует, когда обязателен)',
  })
  @ApiUnauthorizedResponse({
    type: ApiErrorResponseDto,
    description: 'Нет или неверный access token',
  })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto, description: 'PLAYER_ID_MISMATCH' })
  @ApiServiceUnavailableResponse({
    type: ApiErrorResponseDto,
    description: 'PostgreSQL недоступен',
  })
  @ApiInternalServerErrorResponse({ type: ApiErrorResponseDto })
  async getLeaderboard(
    @OptionalCurrentUser() user: AuthenticatedUser | undefined,
    @PlayerIdHeader() playerIdHeader: string | undefined,
  ): Promise<LeaderboardResponseDto> {
    const userId = resolveLeaderboardViewer(
      user,
      playerIdHeader,
      this.config.leaderboard.requirePlayerHeader,
    );
    return this.leaderboard.getLeaderboard(userId);
  }
}
