import { randomUUID } from 'node:crypto';

import type { PrismaService } from '../../apps/api/src/infrastructure/database/prisma.service';

/**
 * Пользователи для тестов scoring (§23.4): bets, player_scores и score_ledger ссылаются на users.
 * Хеш пароля — фиктивная строка: эти пользователи не входят в систему. Для сценариев входа
 * используйте регистрацию через AuthService / HTTP API.
 */
export interface TestUserOptions {
  id?: string;
  email?: string;
  role?: 'PLAYER' | 'ADMIN';
  status?: 'ACTIVE' | 'BLOCKED';
}

const FAKE_PASSWORD_HASH = '$argon2id$v=19$m=19456,t=2,p=1$dGVzdC1vbmx5$dGVzdC1vbmx5LWhhc2g';

/**
 * Создаёт пользователя; для PLAYER — вместе с нулевой строкой player_scores в той же
 * транзакции, как регистрация (§23.3.1). Возвращает id.
 */
export async function createTestUser(
  prisma: PrismaService,
  options: TestUserOptions = {},
): Promise<string> {
  const id = options.id ?? randomUUID();
  const role = options.role ?? 'PLAYER';
  const email = options.email ?? `${id}@test.example`;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      INSERT INTO users (id, email, password_hash, role, status)
      VALUES (${id}::uuid, ${email}, ${FAKE_PASSWORD_HASH}, ${role}::user_role,
              ${options.status ?? 'ACTIVE'}::user_status)`;
    if (role === 'PLAYER') {
      await tx.$executeRaw`
        INSERT INTO player_scores (player_id, total_score, updated_at)
        VALUES (${id}::uuid, 0, NOW())`;
    }
  });
  return id;
}

/** Создаёт PLAYER-пользователей с заданными id (если ещё не существуют). */
export async function ensurePlayers(prisma: PrismaService, ...ids: string[]): Promise<void> {
  for (const id of ids) {
    const existing = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM users WHERE id = ${id}::uuid`;
    if (existing.length === 0) {
      await createTestUser(prisma, { id });
    }
  }
}
