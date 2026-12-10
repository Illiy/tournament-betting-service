import { SetMetadata } from '@nestjs/common';

import type { UserRole } from '../../modules/users/user.types';

export const ROLES_KEY = 'iam:roles';

/** Endpoint доступен только указанным ролям (§23.10); проверяет RolesGuard. */
export const Roles = (...roles: UserRole[]): MethodDecorator & ClassDecorator =>
  SetMetadata(ROLES_KEY, roles);
