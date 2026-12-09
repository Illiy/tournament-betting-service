import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

import { PLAYER_ID_HEADER, PlayerIdHeaderPipe } from '../pipes/player-id-header.pipe';

const readPlayerIdHeader = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const request = context.switchToHttp().getRequest<Request>();
  return request.headers[PLAYER_ID_HEADER.toLowerCase()];
});

/** Значение X-Player-Id, проверенное на наличие и формат UUID. */
export const PlayerId = (): ParameterDecorator => readPlayerIdHeader(undefined, PlayerIdHeaderPipe);
