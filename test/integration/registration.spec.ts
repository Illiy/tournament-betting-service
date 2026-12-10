import { Injectable } from '@nestjs/common';

import { ApiException } from '../../apps/api/src/common/filters/api-exception';
import type { TransactionClient } from '../../apps/api/src/infrastructure/database/transaction-runner.service';
import { UsersRepository } from '../../apps/api/src/modules/users/users.repository';
import { countRows, playerScore, resetDatabase } from '../support/database';
import { createIamContext, type IamContext, TEST_PASSWORD, uniqueEmail } from '../support/iam';
import { failureOf } from '../support/integration';

const CLIENT = { userAgent: 'integration-test', ipAddress: '127.0.0.1' };

/** Failpoint: вставка строки рейтинга падает после вставки пользователя (§23.3.1). */
@Injectable()
class FailingScoreInsert extends UsersRepository {
  override insertInitialScore(_tx: TransactionClient, _playerId: string): Promise<void> {
    return Promise.reject(new Error('failpoint: player_scores insert'));
  }
}

/** §23.3: регистрация игрока — users + player_scores (0) одной транзакцией. */
describe('Registration on PostgreSQL', () => {
  let ctx: IamContext;

  beforeAll(async () => {
    ctx = await createIamContext();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
  });

  it('creates the user, its zero score row and the first session together', async () => {
    const result = await ctx.auth.register(
      { email: ' New.Player@Example.com ', password: TEST_PASSWORD },
      CLIENT,
    );

    const users = await ctx.prisma.$queryRaw<
      Array<{ email: string; role: string; status: string; password_hash: string }>
    >`SELECT email, role::text AS role, status::text AS status, password_hash FROM users`;
    expect(users).toEqual([
      expect.objectContaining({
        email: 'new.player@example.com',
        role: 'PLAYER',
        status: 'ACTIVE',
      }),
    ]);
    expect(users[0]?.password_hash).toMatch(/^\$argon2id\$/);
    expect(users[0]?.password_hash).not.toContain(TEST_PASSWORD);
    expect(await playerScore(ctx.prisma, result.user.id)).toBe('0.000000');
    expect(await countRows(ctx.prisma, 'auth_sessions')).toBe(1);
    expect(await countRows(ctx.prisma, 'refresh_tokens')).toBe(1);
  });

  it('rolls back the user when the score row cannot be inserted', async () => {
    const failing = await createIamContext({
      overrides: [{ provide: UsersRepository, useClass: FailingScoreInsert }],
    });
    try {
      const error = await failureOf(
        failing.users.registerPlayer({ email: uniqueEmail(), passwordHash: 'hash' }),
      );

      expect(error).toEqual(new Error('failpoint: player_scores insert'));
      expect(await countRows(ctx.prisma, 'users')).toBe(0);
      expect(await countRows(ctx.prisma, 'player_scores')).toBe(0);
    } finally {
      await failing.close();
    }
  });

  it('answers 409 EMAIL_ALREADY_REGISTERED for a duplicate email, ignoring case and spaces', async () => {
    await ctx.auth.register({ email: 'dup@example.com', password: TEST_PASSWORD }, CLIENT);

    const error = await failureOf(
      ctx.auth.register({ email: ' DUP@example.com', password: TEST_PASSWORD }, CLIENT),
    );

    expect(error).toBeInstanceOf(ApiException);
    expect((error as ApiException).getStatus()).toBe(409);
    expect((error as ApiException).code).toBe('EMAIL_ALREADY_REGISTERED');
    expect(await countRows(ctx.prisma, 'users')).toBe(1);
    expect(await countRows(ctx.prisma, 'player_scores')).toBe(1);
    expect(await countRows(ctx.prisma, 'auth_sessions')).toBe(1);
  });

  it('lets only one of two concurrent registrations of the same email succeed', async () => {
    const attempts = await Promise.allSettled([
      ctx.users.registerPlayer({ email: 'race@example.com', passwordHash: 'hash' }),
      ctx.users.registerPlayer({ email: 'race@example.com', passwordHash: 'hash' }),
    ]);

    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === 'rejected');
    expect((rejected?.reason as ApiException).code).toBe('EMAIL_ALREADY_REGISTERED');
    expect(await countRows(ctx.prisma, 'users')).toBe(1);
    expect(await countRows(ctx.prisma, 'player_scores')).toBe(1);
  });

  it('creates an administrator without a score row', async () => {
    const admin = await ctx.users.createAdmin({
      email: uniqueEmail('admin'),
      passwordHash: 'hash',
    });

    expect(admin.role).toBe('ADMIN');
    expect(await playerScore(ctx.prisma, admin.id)).toBeNull();
  });

  it('blocks a user: revokes all sessions and token families and writes the audit log', async () => {
    const admin = await ctx.users.createAdmin({
      email: uniqueEmail('admin'),
      passwordHash: 'hash',
    });
    const player = await ctx.auth.register(
      { email: uniqueEmail(), password: TEST_PASSWORD },
      CLIENT,
    );
    await ctx.auth.login({ email: player.user.email, password: TEST_PASSWORD }, CLIENT);

    const result = await ctx.users.block({
      actorId: admin.id,
      targetId: player.user.id,
      reason: 'Fraud investigation',
      requestId: 'req-block-1',
    });

    expect(result).toMatchObject({ changed: true, revokedSessions: 2 });
    const active = await ctx.prisma.$queryRaw<Array<{ sessions: number; tokens: number }>>`
      SELECT
        (SELECT COUNT(*)::int FROM auth_sessions WHERE revoked_at IS NULL) AS sessions,
        (SELECT COUNT(*)::int FROM refresh_tokens WHERE revoked_at IS NULL) AS tokens
    `;
    expect(active).toEqual([{ sessions: 0, tokens: 0 }]);
    const audit = await ctx.prisma.$queryRaw<
      Array<{
        actor_id: string;
        actor: string;
        action: string;
        target: string;
        reason: string;
        request_id: string;
      }>
    >`SELECT actor_id::text AS actor_id, actor, action, target, reason, request_id FROM admin_audit_log`;
    expect(audit).toEqual([
      {
        actor_id: admin.id,
        actor: admin.email,
        action: 'user.block',
        target: `user:${player.user.id}`,
        reason: 'Fraud investigation',
        request_id: 'req-block-1',
      },
    ]);
    // Заблокированный игрок остаётся в рейтинге: строка player_scores на месте.
    expect(await playerScore(ctx.prisma, player.user.id)).toBe('0.000000');
  });
});
