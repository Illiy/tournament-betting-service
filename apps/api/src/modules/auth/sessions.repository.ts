import { Injectable } from '@nestjs/common';

import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import type { UserRole, UserStatus } from '../users/user.types';

export interface NewSession {
  userId: string;
  userAgent: string | null;
  ipAddress: string | null;
  ttlDays: number;
}

export interface NewRefreshToken {
  sessionId: string;
  tokenHash: string;
  familyId: string;
  ttlDays: number;
}

/** Refresh token вместе с сессией и пользователем, прочитанный под блокировкой строки токена. */
export interface StoredRefreshToken {
  id: string;
  sessionId: string;
  familyId: string;
  used: boolean;
  revoked: boolean;
  expired: boolean;
  sessionRevoked: boolean;
  sessionExpired: boolean;
  userId: string;
  email: string;
  role: UserRole;
  status: UserStatus;
}

interface StoredRefreshTokenRow {
  id: string;
  session_id: string;
  family_id: string;
  used: boolean;
  revoked: boolean;
  expired: boolean;
  session_revoked: boolean;
  session_expired: boolean;
  user_id: string;
  email: string;
  role: UserRole;
  status: UserStatus;
}

/**
 * SQL сессий и refresh tokens (§23.7–23.9). В базе только SHA-256 токена (token_hash): сам
 * токен не хранится и не логируется. Сроки сравниваются с NOW() базы — одни часы для всех
 * экземпляров API.
 */
@Injectable()
export class SessionsRepository {
  async createSession(tx: TransactionClient, session: NewSession): Promise<string> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO auth_sessions (user_id, expires_at, user_agent, ip_address)
      VALUES (
        ${session.userId}::uuid,
        NOW() + make_interval(days => ${session.ttlDays}::int),
        ${session.userAgent},
        ${session.ipAddress}::inet
      )
      RETURNING id::text AS id
    `;
    const row = rows[0];
    if (!row) {
      throw new Error('INSERT INTO auth_sessions returned no row');
    }
    return row.id;
  }

  async insertRefreshToken(tx: TransactionClient, token: NewRefreshToken): Promise<string> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO refresh_tokens (session_id, token_hash, family_id, expires_at)
      VALUES (
        ${token.sessionId}::uuid,
        ${token.tokenHash},
        ${token.familyId}::uuid,
        NOW() + make_interval(days => ${token.ttlDays}::int)
      )
      RETURNING id::text AS id
    `;
    const row = rows[0];
    if (!row) {
      throw new Error('INSERT INTO refresh_tokens returned no row');
    }
    return row.id;
  }

  /** Токен по хешу; строка токена блокируется — параллельные refresh одного токена идут по очереди. */
  async findForRotation(
    tx: TransactionClient,
    tokenHash: string,
  ): Promise<StoredRefreshToken | null> {
    const rows = await tx.$queryRaw<StoredRefreshTokenRow[]>`
      SELECT
        rt.id::text AS id,
        rt.session_id::text AS session_id,
        rt.family_id::text AS family_id,
        rt.used_at IS NOT NULL AS used,
        rt.revoked_at IS NOT NULL AS revoked,
        rt.expires_at <= NOW() AS expired,
        s.revoked_at IS NOT NULL AS session_revoked,
        s.expires_at <= NOW() AS session_expired,
        u.id::text AS user_id,
        u.email,
        u.role::text AS role,
        u.status::text AS status
      FROM refresh_tokens rt
      JOIN auth_sessions s ON s.id = rt.session_id
      JOIN users u ON u.id = s.user_id
      WHERE rt.token_hash = ${tokenHash}
      FOR UPDATE OF rt
    `;
    const row = rows[0];
    return row
      ? {
          id: row.id,
          sessionId: row.session_id,
          familyId: row.family_id,
          used: row.used,
          revoked: row.revoked,
          expired: row.expired,
          sessionRevoked: row.session_revoked,
          sessionExpired: row.session_expired,
          userId: row.user_id,
          email: row.email,
          role: row.role,
          status: row.status,
        }
      : null;
  }

  /**
   * Помечает токен использованным, только если он ещё не использован и не отозван (условный
   * UPDATE, §23.8). false — токен успели использовать или отозвать параллельно.
   */
  async markUsed(tx: TransactionClient, tokenId: string, replacedById: string): Promise<boolean> {
    const updated = await tx.$executeRaw`
      UPDATE refresh_tokens
      SET used_at = NOW(), replaced_by_id = ${replacedById}::uuid
      WHERE id = ${tokenId}::uuid AND used_at IS NULL AND revoked_at IS NULL
    `;
    return updated === 1;
  }

  /** Активность сессии; срок сессии продлевается вместе с новым refresh token (скользящий). */
  async touchSession(tx: TransactionClient, sessionId: string, ttlDays: number): Promise<void> {
    await tx.$executeRaw`
      UPDATE auth_sessions
      SET last_used_at = NOW(), expires_at = NOW() + make_interval(days => ${ttlDays}::int)
      WHERE id = ${sessionId}::uuid
    `;
  }

  /** Отзывает всю family токенов (повторное использование, §23.9). */
  async revokeFamily(tx: TransactionClient, familyId: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE refresh_tokens SET revoked_at = NOW()
      WHERE family_id = ${familyId}::uuid AND revoked_at IS NULL
    `;
  }

  /** Отзывает сессию и все её токены. true — сессия была активной. */
  async revokeSession(tx: TransactionClient, sessionId: string): Promise<boolean> {
    const updated = await tx.$executeRaw`
      UPDATE auth_sessions SET revoked_at = NOW()
      WHERE id = ${sessionId}::uuid AND revoked_at IS NULL
    `;
    await tx.$executeRaw`
      UPDATE refresh_tokens SET revoked_at = NOW()
      WHERE session_id = ${sessionId}::uuid AND revoked_at IS NULL
    `;
    return updated === 1;
  }
}
