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

/**
 * Пользователь, если JwtAuthGuard его установил; undefined — запрос тестового режима
 * X-Player-Id без токена (PlayerHeaderTestMode). Только для таких маршрутов: остальные
 * получают пользователя через @CurrentUser().
 */
export const OptionalCurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedUser | undefined =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().user,
);
