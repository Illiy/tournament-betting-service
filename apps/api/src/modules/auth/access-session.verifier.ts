import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { ApiErrorCode, ApiException } from '../../common/filters/api-exception';
import type { AccessTokenClaims, AuthenticatedUser } from '../../common/guards/authenticated-user';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import type { UserRole, UserStatus } from '../users/user.types';
import { invalidAccessToken } from './access-token.service';
import { type AccessDenialReason, AuthMetrics } from './auth.metrics';

/** Состояние сессии `sid` и её пользователя на момент запроса. */
export interface AccessSessionState {
  role: UserRole;
  status: UserStatus;
  revoked: boolean;
  expired: boolean;
}

interface AccessSessionRow {
  role: UserRole;
  status: UserStatus;
  revoked: boolean;
  expired: boolean;
}

export type AccessDecision = { allowed: true } | { allowed: false; reason: AccessDenialReason };

/**
 * Решение по состоянию из БД (чистая функция). Порядок проверок:
 * 1. сессии нет или она другого пользователя — токен не наш (401);
 * 2. пользователь заблокирован — 403 ACCOUNT_BLOCKED, как у login и refresh: блокировка
 *    отзывает и сессии, но сообщить клиенту полезнее о блокировке;
 * 3. сессия отозвана (logout, logout-all, reuse detection, блокировка) или истекла — 401;
 * 4. роль в БД отличается от роли токена — 403 ROLE_CHANGED: права токена устарели.
 */
export function accessDecisionOf(
  state: AccessSessionState | null,
  claims: Pick<AccessTokenClaims, 'role'>,
): AccessDecision {
  if (!state) {
    return { allowed: false, reason: 'unknown_session' };
  }
  if (state.status !== 'ACTIVE') {
    return { allowed: false, reason: 'account_blocked' };
  }
  if (state.revoked) {
    return { allowed: false, reason: 'session_revoked' };
  }
  if (state.expired) {
    return { allowed: false, reason: 'session_expired' };
  }
  if (state.role !== claims.role) {
    return { allowed: false, reason: 'role_changed' };
  }
  return { allowed: true };
}

/** Ответ клиенту по причине отказа (§26.5): 401 — войти заново, 403 — нет прав. */
export function accessDenialException(reason: AccessDenialReason): ApiException {
  switch (reason) {
    case 'unknown_session':
      return invalidAccessToken();
    case 'account_blocked':
      return new ApiException(
        HttpStatus.FORBIDDEN,
        ApiErrorCode.ACCOUNT_BLOCKED,
        'Account is blocked',
      );
    case 'session_revoked':
    case 'session_expired':
      return new ApiException(
        HttpStatus.UNAUTHORIZED,
        ApiErrorCode.SESSION_REVOKED,
        'Session has been revoked or has expired',
      );
    case 'role_changed':
      return new ApiException(
        HttpStatus.FORBIDDEN,
        ApiErrorCode.ROLE_CHANGED,
        'User role has changed, refresh the access token',
      );
  }
}

/**
 * Проверка access token по БД на каждом аутентифицированном запросе (§23.12): мгновенный отзыв.
 *
 * Один запрос по первичным ключам auth_sessions и users, без кеша: после logout, logout-all,
 * блокировки или смены роли в БД уже выданный токен перестаёт действовать на следующем же
 * запросе — на всех экземплярах API, включая read-only dev-tools и лидерборд. Сроки сравниваются
 * с NOW() базы: одни часы для всех экземпляров. Недоступность базы — ошибка запроса (503 через
 * AllExceptionsFilter): без проверки доступ не выдаётся (fail closed).
 */
@Injectable()
export class AccessSessionVerifier {
  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: AuthMetrics,
    @InjectPinoLogger(AccessSessionVerifier.name) private readonly logger: PinoLogger,
  ) {}

  /** Пользователь запроса или ApiException с кодом отказа. */
  async authenticate(claims: AccessTokenClaims): Promise<AuthenticatedUser> {
    const state = await this.stateOf(claims);
    const decision = accessDecisionOf(state, claims);
    if (!decision.allowed) {
      this.metrics.accessDenied.inc({ reason: decision.reason });
      // userId и sessionId допустимы в логах (§23.13); токен и его claims целиком — нет.
      this.logger.warn(
        {
          securityEvent: 'auth.access_denied',
          reason: decision.reason,
          userId: claims.id,
          sessionId: claims.sessionId,
        },
        'Access token rejected by the session check',
      );
      throw accessDenialException(decision.reason);
    }
    return claims;
  }

  /** Сессия `sid` того же пользователя `sub`; null — такой сессии нет. */
  private async stateOf(claims: AccessTokenClaims): Promise<AccessSessionState | null> {
    const rows = await this.prisma.api.$queryRaw<AccessSessionRow[]>`
      SELECT
        u.role::text AS role,
        u.status::text AS status,
        s.revoked_at IS NOT NULL AS revoked,
        s.expires_at <= NOW() AS expired
      FROM auth_sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.id = ${claims.sessionId}::uuid AND s.user_id = ${claims.id}::uuid
    `;
    return rows[0] ?? null;
  }
}
