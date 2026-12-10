import { createParamDecorator, type ExecutionContext } from '@nestjs/common';

import type { AuthenticatedRequest } from '../guards/authenticated-user';

/** Идентификатор запроса (X-Request-Id, его назначает pino-http): для аудита и корреляции. */
export const RequestId = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string | undefined => {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    return typeof request.id === 'string' ? request.id : undefined;
  },
);
