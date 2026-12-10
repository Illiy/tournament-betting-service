import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

import { PLAYER_ID_HEADER, PlayerIdHeaderPipe } from '../pipes/player-id-header.pipe';

const readPlayerIdHeader = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const request = context.switchToHttp().getRequest<Request>();
  return request.headers[PLAYER_ID_HEADER.toLowerCase()];
});

/**
 * Значение X-Player-Id, проверенное на формат UUID; undefined — заголовка нет.
 * Это не identity: контроллер сверяет его с JWT `sub` (§10.1).
 */
export const PlayerIdHeader = (): ParameterDecorator =>
  readPlayerIdHeader(undefined, PlayerIdHeaderPipe);
