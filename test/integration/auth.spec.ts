import { randomUUID } from 'node:crypto';

import { ApiException } from '../../apps/api/src/common/filters/api-exception';
import type { AccessTokenClaims } from '../../apps/api/src/common/guards/authenticated-user';
import { AccessSessionVerifier } from '../../apps/api/src/modules/auth/access-session.verifier';
import { AccessTokenService } from '../../apps/api/src/modules/auth/access-token.service';
import { PasswordHasher } from '../../apps/api/src/modules/auth/password-hasher.service';
import { hashRefreshToken } from '../../apps/api/src/modules/auth/refresh-token';
import { countRows, resetDatabase } from '../support/database';
import { createIamContext, type IamContext, TEST_PASSWORD, uniqueEmail } from '../support/iam';
import { failureOf } from '../support/integration';
import { metricValue } from '../support/metrics';

const CLIENT = { userAgent: 'integration-test', ipAddress: '127.0.0.1' };

interface TokenRow {
  id: string;
  session_id: string;
  token_hash: string;
  family_id: string;
  used: boolean;
  revoked: boolean;
  replaced_by_id: string | null;
}

/** §23.7–23.12: сессии, ротация refresh token и reuse detection на реальном PostgreSQL. */
describe('Auth sessions on PostgreSQL', () => {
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

  const tokens = (): Promise<TokenRow[]> => ctx.prisma.$queryRaw<TokenRow[]>`
    SELECT
      id::text AS id,
      session_id::text AS session_id,
      token_hash,
      family_id::text AS family_id,
      used_at IS NOT NULL AS used,
      revoked_at IS NOT NULL AS revoked,
      replaced_by_id::text AS replaced_by_id
    FROM refresh_tokens
    ORDER BY created_at, id
  `;

  async function registered() {
    return ctx.auth.register({ email: uniqueEmail(), password: TEST_PASSWORD }, CLIENT);
  }

  it('stores only the SHA-256 of the refresh token and the client of the session', async () => {
    const { refreshToken } = await registered();

    const rows = await tokens();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash).toBe(hashRefreshToken(refreshToken));
    const sessions = await ctx.prisma.$queryRaw<Array<{ user_agent: string; ip: string }>>`
      SELECT user_agent, host(ip_address) AS ip FROM auth_sessions
    `;
    expect(sessions).toEqual([{ user_agent: 'integration-test', ip: '127.0.0.1' }]);
  });

  it('rotates the token within the same family and marks the old one used', async () => {
    const first = await registered();

    const second = await ctx.auth.refresh(first.refreshToken);

    expect(second.refreshToken).not.toBe(first.refreshToken);
    const [old, current] = await tokens();
    expect(old).toMatchObject({ used: true, revoked: false, replaced_by_id: current?.id });
    expect(current).toMatchObject({
      used: false,
      revoked: false,
      family_id: old?.family_id,
      session_id: old?.session_id,
      token_hash: hashRefreshToken(second.refreshToken),
    });
    // Новый токен тоже обновляется.
    await expect(ctx.auth.refresh(second.refreshToken)).resolves.toBeDefined();
  });

  it('revokes the whole family and the session when a used token is presented again', async () => {
    const first = await registered();
    const second = await ctx.auth.refresh(first.refreshToken);

    const reuse = await failureOf(ctx.auth.refresh(first.refreshToken));

    expect((reuse as ApiException).code).toBe('REFRESH_TOKEN_REUSED');
    expect((await tokens()).every((row) => row.revoked)).toBe(true);
    const sessions = await ctx.prisma.$queryRaw<Array<{ revoked: boolean }>>`
      SELECT revoked_at IS NOT NULL AS revoked FROM auth_sessions
    `;
    expect(sessions).toEqual([{ revoked: true }]);
    // Токен легитимного клиента тоже больше не действует: вор и владелец входят заново.
    expect(((await failureOf(ctx.auth.refresh(second.refreshToken))) as ApiException).code).toBe(
      'INVALID_REFRESH_TOKEN',
    );
    expect(metricValue(await ctx.metrics(), 'auth_refresh_reuse_detected_total')).toBe(1);
  });

  it('lets exactly one of two concurrent refreshes with the same token rotate it', async () => {
    const first = await registered();

    const attempts = await Promise.allSettled([
      ctx.auth.refresh(first.refreshToken),
      ctx.auth.refresh(first.refreshToken),
    ]);

    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === 'rejected');
    expect(rejected?.reason).toBeInstanceOf(ApiException);
    // Второй запрос видит уже использованный токен (строка заблокирована FOR UPDATE).
    expect((rejected?.reason as ApiException).code).toBe('REFRESH_TOKEN_REUSED');
    expect(await countRows(ctx.prisma, 'refresh_tokens')).toBe(2);
  });

  it('logs out one session and keeps the others', async () => {
    const first = await registered();
    const second = await ctx.auth.login(
      { email: first.user.email, password: TEST_PASSWORD },
      CLIENT,
    );

    await ctx.auth.logout(first.refreshToken);

    expect(((await failureOf(ctx.auth.refresh(first.refreshToken))) as ApiException).code).toBe(
      'INVALID_REFRESH_TOKEN',
    );
    await expect(ctx.auth.refresh(second.refreshToken)).resolves.toBeDefined();
  });

  it('logs out of every session with logout-all', async () => {
    const first = await registered();
    const second = await ctx.auth.login(
      { email: first.user.email, password: TEST_PASSWORD },
      CLIENT,
    );

    await expect(ctx.auth.logoutAll(first.user.id)).resolves.toBe(2);

    for (const token of [first.refreshToken, second.refreshToken]) {
      expect(((await failureOf(ctx.auth.refresh(token))) as ApiException).code).toBe(
        'INVALID_REFRESH_TOKEN',
      );
    }
  });

  it('refuses login and refresh of a blocked user', async () => {
    const admin = await ctx.users.createAdmin({
      email: uniqueEmail('admin'),
      passwordHash: 'hash',
    });
    const player = await registered();
    // Сессия, созданная до блокировки, отзывается блокировкой.
    await ctx.users.block({ actorId: admin.id, targetId: player.user.id, reason: 'Abuse' });

    expect(
      (
        (await failureOf(
          ctx.auth.login({ email: player.user.email, password: TEST_PASSWORD }, CLIENT),
        )) as ApiException
      ).code,
    ).toBe('ACCOUNT_BLOCKED');
    expect(((await failureOf(ctx.auth.refresh(player.refreshToken))) as ApiException).code).toBe(
      'INVALID_REFRESH_TOKEN',
    );

    await ctx.users.unblock({ actorId: admin.id, targetId: player.user.id, reason: 'Resolved' });
    await expect(
      ctx.auth.login({ email: player.user.email, password: TEST_PASSWORD }, CLIENT),
    ).resolves.toBeDefined();
  });

  /**
   * §23.12: access token действует, пока жива его сессия `sid`. Проверяется настоящим
   * AccessSessionVerifier (тот же запрос, что у JwtAuthGuard) на реальном PostgreSQL.
   */
  describe('access token session check', () => {
    const verifier = () => ctx.get(AccessSessionVerifier);
    const claimsOf = (token: string): AccessTokenClaims =>
      ctx.get(AccessTokenService).verify(token);
    const denial = async (token: string): Promise<ApiException> => {
      const error = await failureOf(verifier().authenticate(claimsOf(token)));
      if (!(error instanceof ApiException)) {
        throw new Error(`Expected an ApiException, got ${String(error)}`);
      }
      return error;
    };
    const denied = async (reason: string): Promise<number> =>
      metricValue(await ctx.metrics(), 'auth_access_denied_total', { reason }) ?? 0;

    it('binds the access token to the session of the login and accepts it while it lives', async () => {
      const session = await registered();
      const claims = claimsOf(session.accessToken);

      const rows = await ctx.prisma.$queryRaw<Array<{ user_id: string }>>`
        SELECT user_id::text AS user_id FROM auth_sessions WHERE id = ${claims.sessionId}::uuid
      `;
      expect(rows).toEqual([{ user_id: session.user.id }]);
      await expect(verifier().authenticate(claims)).resolves.toEqual(claims);
    });

    it('rejects the access token right after logout and keeps the other sessions', async () => {
      const first = await registered();
      const second = await ctx.auth.login(
        { email: first.user.email, password: TEST_PASSWORD },
        CLIENT,
      );
      const before = await denied('session_revoked');

      await ctx.auth.logout(first.refreshToken);

      const error = await denial(first.accessToken);
      expect(error.getStatus()).toBe(401);
      expect(error.code).toBe('SESSION_REVOKED');
      await expect(verifier().authenticate(claimsOf(second.accessToken))).resolves.toBeDefined();
      expect(await denied('session_revoked')).toBe(before + 1);
    });

    it('rejects the access tokens of every session after logout-all', async () => {
      const first = await registered();
      const second = await ctx.auth.login(
        { email: first.user.email, password: TEST_PASSWORD },
        CLIENT,
      );

      await ctx.auth.logoutAll(first.user.id);

      for (const token of [first.accessToken, second.accessToken]) {
        expect((await denial(token)).code).toBe('SESSION_REVOKED');
      }
    });

    it('answers 403 ACCOUNT_BLOCKED to a blocked user until a new login after unblocking', async () => {
      const admin = await ctx.users.createAdmin({
        email: uniqueEmail('admin'),
        passwordHash: 'hash',
      });
      const player = await registered();

      await ctx.users.block({ actorId: admin.id, targetId: player.user.id, reason: 'Abuse' });

      const blocked = await denial(player.accessToken);
      expect(blocked.getStatus()).toBe(403);
      expect(blocked.code).toBe('ACCOUNT_BLOCKED');

      // Блокировка отозвала сессию: после разблокировки старый токен не оживает.
      await ctx.users.unblock({ actorId: admin.id, targetId: player.user.id, reason: 'Resolved' });
      expect((await denial(player.accessToken)).code).toBe('SESSION_REVOKED');
      const again = await ctx.auth.login(
        { email: player.user.email, password: TEST_PASSWORD },
        CLIENT,
      );
      await expect(verifier().authenticate(claimsOf(again.accessToken))).resolves.toBeDefined();
    });

    it('answers 403 ACCOUNT_BLOCKED when the status is changed in the database directly', async () => {
      const player = await registered();

      await ctx.prisma.$executeRaw`
        UPDATE users SET status = 'BLOCKED', updated_at = NOW() WHERE id = ${player.user.id}::uuid
      `;

      expect((await denial(player.accessToken)).code).toBe('ACCOUNT_BLOCKED');
    });

    it('answers 403 ROLE_CHANGED to a token whose role differs from the database', async () => {
      const admin = await ctx.users.createAdmin({
        email: uniqueEmail('admin'),
        passwordHash: await ctx.get(PasswordHasher).hash(TEST_PASSWORD),
      });
      const session = await ctx.auth.login({ email: admin.email, password: TEST_PASSWORD }, CLIENT);
      expect(claimsOf(session.accessToken).role).toBe('ADMIN');

      await ctx.prisma.$executeRaw`
        UPDATE users SET role = 'PLAYER', updated_at = NOW() WHERE id = ${admin.id}::uuid
      `;

      const error = await denial(session.accessToken);
      expect(error.getStatus()).toBe(403);
      expect(error.code).toBe('ROLE_CHANGED');
      // Refresh выдаёт токен с текущей ролью: он снова принимается.
      const refreshed = await ctx.auth.refresh(session.refreshToken);
      const claims = claimsOf(refreshed.accessToken);
      expect(claims).toMatchObject({
        role: 'PLAYER',
        sessionId: claimsOf(session.accessToken).sessionId,
      });
      await expect(verifier().authenticate(claims)).resolves.toMatchObject({ role: 'PLAYER' });
    });

    it('answers 401 SESSION_REVOKED once the session has expired', async () => {
      const session = await registered();
      const before = await denied('session_expired');

      await ctx.prisma.$executeRaw`
        UPDATE auth_sessions SET expires_at = NOW() - interval '1 second'
        WHERE id = ${claimsOf(session.accessToken).sessionId}::uuid
      `;

      expect((await denial(session.accessToken)).code).toBe('SESSION_REVOKED');
      expect(await denied('session_expired')).toBe(before + 1);
    });

    it('answers 401 INVALID_ACCESS_TOKEN for a session that does not exist or is someone else', async () => {
      const first = await registered();
      const second = await registered();
      const tokens = ctx.get(AccessTokenService);

      const unknown = tokens.issue({ id: first.user.id, role: 'PLAYER', sessionId: randomUUID() });
      // sub одного пользователя, sid — сессия другого: токен не наш.
      const foreign = tokens.issue({
        id: first.user.id,
        role: 'PLAYER',
        sessionId: claimsOf(second.accessToken).sessionId,
      });

      for (const { token } of [unknown, foreign]) {
        const error = await denial(token);
        expect(error.getStatus()).toBe(401);
        expect(error.code).toBe('INVALID_ACCESS_TOKEN');
      }
    });

    it('logs a rejection with the user and the session, never the token', async () => {
      const session = await registered();
      await ctx.auth.logout(session.refreshToken);
      ctx.logs.clear();

      await denial(session.accessToken);

      const claims = claimsOf(session.accessToken);
      expect(
        ctx.logs.withMessage('Access token rejected by the session check', {
          securityEvent: 'auth.access_denied',
          reason: 'session_revoked',
          userId: claims.id,
          sessionId: claims.sessionId,
        }),
      ).toHaveLength(1);
      expect(ctx.logs.raw.join('\n')).not.toContain(session.accessToken);
    });
  });
});
