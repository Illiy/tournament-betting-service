import { createParamDecorator, type ExecutionContext } from '@nestjs/common';

import { ApiErrorCode, ApiException } from '../filters/api-exception';
import type { AuthenticatedRequest, AuthenticatedUser } from '../guards/authenticated-user';

/**
 * Пользователь, установленный JwtAuthGuard. На маршруте без проверенного JWT — 401:
 * обработчик никогда не получает пустую identity.
 */
export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedUser => {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!request.user) {
      throw new ApiException(401, ApiErrorCode.AUTHENTICATION_REQUIRED, 'Authentication required');
    }
    return request.user;
  },
);
