import { type CanActivate, type ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import type { UserRole } from '../../modules/users/user.types';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { ApiErrorCode, ApiException } from '../filters/api-exception';
import type { AuthenticatedRequest } from './authenticated-user';

/**
 * RBAC (§23.10): маршрут с @Roles(...) доступен только перечисленным ролям. Роль — из
 * `request.user`, который ставит JwtAuthGuard (выполняется раньше) только после проверки по БД:
 * она совпадает с текущей ролью пользователя в базе (§23.12), а не просто взята из токена.
 * PLAYER на ADMIN-маршруте → 403.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') {
      return true;
    }
    const roles = this.reflector.getAllAndOverride<UserRole[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!roles || roles.length === 0) {
      return true;
    }
    const { user } = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!user) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        ApiErrorCode.AUTHENTICATION_REQUIRED,
        'Authentication required',
      );
    }
    if (!roles.includes(user.role)) {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        ApiErrorCode.FORBIDDEN,
        'Insufficient permissions',
      );
    }
    return true;
  }
}
