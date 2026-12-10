import { Injectable } from '@nestjs/common';

import { PrismaService } from '../../infrastructure/database/prisma.service';
import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import type { UserCredentials, UserProfile, UserRole, UserStatus } from './user.types';

interface UserRow {
  id: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  created_at: string;
}

const toProfile = (row: UserRow): UserProfile => ({
  id: row.id,
  email: row.email,
  role: row.role,
  status: row.status,
  createdAt: row.created_at,
});

/**
 * SQL пользователей (§23.3). password_hash читается только для проверки пароля
 * (findCredentialsByEmail) и никогда не возвращается в API.
 */
@Injectable()
export class UsersRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Вставка пользователя; уникальность email обеспечивает индекс users_email_key (23505). */
  async insertUser(
    tx: TransactionClient,
    user: { email: string; passwordHash: string; role: UserRole },
  ): Promise<UserProfile> {
    const rows = await tx.$queryRaw<UserRow[]>`
      INSERT INTO users (email, password_hash, role)
      VALUES (${user.email}, ${user.passwordHash}, ${user.role}::user_role)
      RETURNING
        id::text AS id,
        email,
        role::text AS role,
        status::text AS status,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
    `;
    const row = rows[0];
    if (!row) {
      throw new Error('INSERT INTO users returned no row');
    }
    return toProfile(row);
  }

  /**
   * Нулевая строка рейтинга игрока (§23.3.1, §30.1). Только player_id: total_score (0) и
   * updated_at берутся из DEFAULT колонок — у роли API право INSERT есть лишь на player_id
   * (§31.4, DEC-074).
   */
  async insertInitialScore(tx: TransactionClient, playerId: string): Promise<void> {
    await tx.$executeRaw`INSERT INTO player_scores (player_id) VALUES (${playerId}::uuid)`;
  }

  async findCredentialsByEmail(email: string): Promise<UserCredentials | null> {
    const rows = await this.prisma.api.$queryRaw<
      Array<{
        id: string;
        email: string;
        role: UserRole;
        status: UserStatus;
        password_hash: string;
      }>
    >`
      SELECT id::text AS id, email, role::text AS role, status::text AS status, password_hash
      FROM users
      WHERE email = ${email}
    `;
    const row = rows[0];
    return row
      ? {
          id: row.id,
          email: row.email,
          role: row.role,
          status: row.status,
          passwordHash: row.password_hash,
        }
      : null;
  }

  async findById(id: string, tx?: TransactionClient): Promise<UserProfile | null> {
    const client = tx ?? this.prisma.api;
    const rows = await client.$queryRaw<UserRow[]>`
      SELECT
        id::text AS id,
        email,
        role::text AS role,
        status::text AS status,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
      FROM users
      WHERE id = ${id}::uuid
    `;
    const row = rows[0];
    return row ? toProfile(row) : null;
  }

  /** Строка пользователя под блокировкой: смена статуса и отзыв сессий не пересекаются. */
  async lockById(tx: TransactionClient, id: string): Promise<UserProfile | null> {
    const rows = await tx.$queryRaw<UserRow[]>`
      SELECT
        id::text AS id,
        email,
        role::text AS role,
        status::text AS status,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
      FROM users
      WHERE id = ${id}::uuid
      FOR UPDATE
    `;
    const row = rows[0];
    return row ? toProfile(row) : null;
  }

  async setStatus(tx: TransactionClient, id: string, status: UserStatus): Promise<void> {
    await tx.$executeRaw`
      UPDATE users SET status = ${status}::user_status, updated_at = NOW()
      WHERE id = ${id}::uuid
    `;
  }

  /**
   * Отзывает все активные сессии пользователя и refresh tokens этих сессий (все family):
   * logout-all и блокировка (§23.12). Возвращает число отозванных сессий.
   */
  async revokeAllSessions(tx: TransactionClient, userId: string): Promise<number> {
    const sessions = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE auth_sessions SET revoked_at = NOW()
      WHERE user_id = ${userId}::uuid AND revoked_at IS NULL
      RETURNING id::text AS id
    `;
    await tx.$executeRaw`
      UPDATE refresh_tokens SET revoked_at = NOW()
      WHERE revoked_at IS NULL
        AND session_id IN (SELECT id FROM auth_sessions WHERE user_id = ${userId}::uuid)
    `;
    return sessions.length;
  }
}
