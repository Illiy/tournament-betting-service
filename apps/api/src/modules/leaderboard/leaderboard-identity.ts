import { HttpStatus } from '@nestjs/common';

import {
  ApiErrorCode,
  ApiException,
  validationException,
} from '../../common/filters/api-exception';
import type { AuthenticatedUser } from '../../common/guards/authenticated-user';
import { PLAYER_ID_HEADER } from '../../common/pipes/player-id-header.pipe';

/**
 * Кто смотрит рейтинг (§10.1, §23.10). Identity — только `sub` проверенного access token.
 * X-Player-Id — совместимость с исходным контрактом: необязателен (обязателен, если
 * LEADERBOARD_REQUIRE_PLAYER_HEADER=true), а если передан — обязан совпадать с `sub`;
 * подстановка чужого UUID — 403 PLAYER_ID_MISMATCH (для ADMIN тоже).
 *
 * @param header значение X-Player-Id после PlayerIdHeaderPipe: UUID в нижнем регистре или undefined.
 */
export function resolveLeaderboardViewer(
  user: AuthenticatedUser,
  header: string | undefined,
  requireHeader: boolean,
): string {
  if (header === undefined) {
    if (requireHeader) {
      throw validationException(
        [{ field: PLAYER_ID_HEADER, reason: 'REQUIRED' }],
        `${PLAYER_ID_HEADER} header is required`,
      );
    }
    return user.id;
  }
  if (header !== user.id.toLowerCase()) {
    throw new ApiException(
      HttpStatus.FORBIDDEN,
      ApiErrorCode.PLAYER_ID_MISMATCH,
      `${PLAYER_ID_HEADER} does not match the authenticated user`,
    );
  }
  return user.id;
}
