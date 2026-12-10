import type { Request } from 'express';

import type { UserRole } from '../../modules/users/user.types';

/** Claims проверенного access JWT (§23.6): подпись и формат верны, состояние в БД ещё не проверено. */
export interface AccessTokenClaims {
  /** users.id из claim `sub`. */
  id: string;
  /** Роль из claim `role`. */
  role: UserRole;
  /** Claim `jti` токена. */
  tokenId: string;
  /** auth_sessions.id из claim `sid`: сессия, в которой выпущен токен. */
  sessionId: string;
}

/**
 * Пользователь запроса (§23.10): identity — только `sub` проверенного JWT, не заголовки.
 * JwtAuthGuard кладёт его в `request.user` только после проверки по БД: сессия `sid` активна,
 * пользователь ACTIVE, роль в БД совпадает с ролью токена. Поэтому `role` здесь — текущая роль
 * из базы, и RolesGuard ей доверяет.
 */
export type AuthenticatedUser = AccessTokenClaims;

export type AuthenticatedRequest = Request & { user?: AuthenticatedUser; id?: unknown };
