import { SetMetadata } from '@nestjs/common';

export const PLAYER_HEADER_TEST_MODE_KEY = 'iam:playerHeaderTestMode';

/**
 * Маршрут, который в тестовом режиме LEADERBOARD_PLAYER_HEADER_TEST_MODE принимает запрос без
 * access token, только с X-Player-Id (§10.1: «явно включаемый test mode, но не production
 * bypass», DEC-076). Без режима метка ни на что не влияет: маршрут требует JWT, как и все
 * остальные.
 */
export const PlayerHeaderTestMode = (): MethodDecorator =>
  SetMetadata(PLAYER_HEADER_TEST_MODE_KEY, true);
