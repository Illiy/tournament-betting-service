import type { Request } from 'express';

import type { UserRole } from '../../modules/users/user.types';

/** Пользователь из проверенного access JWT (§23.10): identity — только `sub`, не заголовки. */
export interface AuthenticatedUser {
  /** users.id из claim `sub`. */
  id: string;
  role: UserRole;
  /** Claim `jti` токена. */
  tokenId: string;
}

export type AuthenticatedRequest = Request & { user?: AuthenticatedUser; id?: unknown };
