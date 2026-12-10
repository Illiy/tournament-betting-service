import { ApiException } from '../../apps/api/src/common/filters/api-exception';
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
});
