import type { PinoLogger } from 'nestjs-pino';

import { ApiException } from '../../../apps/api/src/common/filters/api-exception';
import type { AppConfig } from '../../../apps/api/src/config/configuration';
import { MetricsService } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import { AccessTokenService } from '../../../apps/api/src/modules/auth/access-token.service';
import { AuthMetrics } from '../../../apps/api/src/modules/auth/auth.metrics';
import { AuthService } from '../../../apps/api/src/modules/auth/auth.service';
import { LoginAttemptsService } from '../../../apps/api/src/modules/auth/login-attempts.service';
import {
  generateRefreshToken,
  hashRefreshToken,
} from '../../../apps/api/src/modules/auth/refresh-token';
import type {
  SessionsRepository,
  StoredRefreshToken,
} from '../../../apps/api/src/modules/auth/sessions.repository';
import type { IamTransactions } from '../../../apps/api/src/modules/users/iam-transactions.service';
import type { UsersRepository } from '../../../apps/api/src/modules/users/users.repository';
import type { UsersService } from '../../../apps/api/src/modules/users/users.service';
import type { UserCredentials } from '../../../apps/api/src/modules/users/user.types';
import { metricValue } from '../../support/metrics';
import { unitConfig } from '../../support/unit';

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const PASSWORD = 'correct horse battery staple';
const CLIENT = { userAgent: 'jest', ipAddress: '127.0.0.1' };
const TX = { tx: true };

async function rejectionOf(promise: Promise<unknown>): Promise<ApiException> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof ApiException)) {
    throw new Error(`Expected an ApiException, got ${String(error)}`);
  }
  return error;
}

/** §23.5–23.12: вход, ротация refresh token, reuse detection, блокировка. */
describe('AuthService', () => {
  let config: AppConfig;
  let metrics: MetricsService;
  let users: { registerPlayer: jest.Mock; findById: jest.Mock };
  let usersRepository: { findCredentialsByEmail: jest.Mock; revokeAllSessions: jest.Mock };
  let sessions: Record<keyof SessionsRepository, jest.Mock>;
  let hasher: { hash: jest.Mock; verify: jest.Mock; verifyDummy: jest.Mock };
  let logger: { info: jest.Mock; warn: jest.Mock; error: jest.Mock };
  let auth: AuthService;

  beforeEach(() => {
    config = unitConfig({ AUTH_LOGIN_MAX_FAILURES: '3', AUTH_LOGIN_LOCKOUT_SECONDS: '120' });
    metrics = new MetricsService();
    users = { registerPlayer: jest.fn(), findById: jest.fn() };
    usersRepository = { findCredentialsByEmail: jest.fn(), revokeAllSessions: jest.fn() };
    sessions = {
      createSession: jest.fn().mockResolvedValue('session-1'),
      insertRefreshToken: jest.fn().mockResolvedValue('token-new'),
      findForRotation: jest.fn(),
      markUsed: jest.fn().mockResolvedValue(true),
      touchSession: jest.fn().mockResolvedValue(undefined),
      revokeFamily: jest.fn().mockResolvedValue(undefined),
      revokeSession: jest.fn().mockResolvedValue(true),
    };
    hasher = {
      hash: jest.fn().mockResolvedValue('$argon2id$hash'),
      verify: jest.fn(),
      verifyDummy: jest.fn().mockResolvedValue(undefined),
    };
    logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const transactions = {
      run: jest.fn((work: (tx: unknown) => Promise<unknown>) => work(TX)),
    };
    auth = new AuthService(
      users as unknown as UsersService,
      usersRepository as unknown as UsersRepository,
      sessions,
      transactions as unknown as IamTransactions,
      hasher,
      new AccessTokenService(config),
      new LoginAttemptsService(config),
      new AuthMetrics(metrics),
      config,
      logger as unknown as PinoLogger,
    );
  });

  const credentials = (overrides: Partial<UserCredentials> = {}): UserCredentials => ({
    id: USER_ID,
    email: 'player@example.com',
    role: 'PLAYER',
    status: 'ACTIVE',
    passwordHash: '$argon2id$stored',
    ...overrides,
  });

  const stored = (overrides: Partial<StoredRefreshToken> = {}): StoredRefreshToken => ({
    id: 'token-old',
    sessionId: 'session-1',
    familyId: 'family-1',
    used: false,
    revoked: false,
    expired: false,
    sessionRevoked: false,
    sessionExpired: false,
    userId: USER_ID,
    email: 'player@example.com',
    role: 'PLAYER',
    status: 'ACTIVE',
    ...overrides,
  });

  const metric = async (name: string, labels: Record<string, string> = {}) =>
    metricValue(await metrics.render(), name, labels);

  /** Ни пароль, ни refresh token, ни хеш не попадают в логи (§23.13). */
  function expectNoSecretsInLogs(...secrets: string[]): void {
    const logged = JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls]);
    for (const secret of secrets) {
      expect(logged).not.toContain(secret);
    }
  }

  describe('register', () => {
    it('creates the player and the first session; only the token hash goes to the database', async () => {
      users.registerPlayer.mockResolvedValue({
        id: USER_ID,
        email: 'player@example.com',
        role: 'PLAYER',
        status: 'ACTIVE',
        createdAt: '2026-12-10T00:00:00.000Z',
      });

      const result = await auth.register(
        { email: 'player@example.com', password: PASSWORD },
        CLIENT,
      );

      expect(hasher.hash).toHaveBeenCalledWith(PASSWORD);
      expect(users.registerPlayer).toHaveBeenCalledWith(
        { email: 'player@example.com', passwordHash: '$argon2id$hash' },
        TX,
      );
      expect(sessions.createSession).toHaveBeenCalledWith(TX, {
        userId: USER_ID,
        userAgent: 'jest',
        ipAddress: '127.0.0.1',
        ttlDays: config.auth.refreshTokenTtlDays,
      });
      const inserted = sessions.insertRefreshToken.mock.calls[0]?.[1] as {
        tokenHash: string;
        familyId: string;
      };
      expect(inserted.tokenHash).toBe(hashRefreshToken(result.refreshToken));
      expect(inserted.tokenHash).not.toBe(result.refreshToken);
      expect(result.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(result.user).toEqual({ id: USER_ID, email: 'player@example.com', role: 'PLAYER' });
      expect(result.expiresIn).toBe(config.auth.jwtAccessTtlSeconds);
      expectNoSecretsInLogs(PASSWORD, result.refreshToken, result.accessToken);
    });
  });

  describe('login', () => {
    it('logs in with the right password', async () => {
      usersRepository.findCredentialsByEmail.mockResolvedValue(credentials());
      hasher.verify.mockResolvedValue(true);

      const result = await auth.login(
        { email: ' Player@Example.com ', password: PASSWORD },
        CLIENT,
      );

      expect(usersRepository.findCredentialsByEmail).toHaveBeenCalledWith('player@example.com');
      expect(result.user.id).toBe(USER_ID);
      expect(sessions.createSession).toHaveBeenCalled();
      expect(await metric('auth_login_attempts_total')).toBe(1);
      expectNoSecretsInLogs(PASSWORD, result.refreshToken);
    });

    it('gives the same neutral 401 for an unknown email and a wrong password', async () => {
      usersRepository.findCredentialsByEmail.mockResolvedValueOnce(null);
      const unknown = await rejectionOf(
        auth.login({ email: 'nobody@example.com', password: PASSWORD }, CLIENT),
      );
      // Время ответа для неизвестного email выравнивается проверкой фиктивного хеша.
      expect(hasher.verifyDummy).toHaveBeenCalledWith(PASSWORD);

      usersRepository.findCredentialsByEmail.mockResolvedValueOnce(credentials());
      hasher.verify.mockResolvedValueOnce(false);
      const wrong = await rejectionOf(
        auth.login({ email: 'player@example.com', password: 'wrong password!!' }, CLIENT),
      );

      for (const error of [unknown, wrong]) {
        expect(error.getStatus()).toBe(401);
        expect(error.code).toBe('INVALID_CREDENTIALS');
        expect(error.message).toBe('Invalid email or password');
      }
      expect(await metric('auth_login_failures_total', { reason: 'invalid_credentials' })).toBe(2);
      expect(sessions.createSession).not.toHaveBeenCalled();
      expectNoSecretsInLogs(PASSWORD, 'wrong password!!', 'nobody@example.com');
    });

    it('locks the email after loginMaxFailures failures with 429 and Retry-After', async () => {
      usersRepository.findCredentialsByEmail.mockResolvedValue(credentials());
      hasher.verify.mockResolvedValue(false);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await rejectionOf(auth.login({ email: 'player@example.com', password: 'nope' }, CLIENT));
      }
      hasher.verify.mockClear();
      hasher.verify.mockResolvedValue(true);

      const locked = await rejectionOf(
        auth.login({ email: 'player@example.com', password: PASSWORD }, CLIENT),
      );

      expect(locked.getStatus()).toBe(429);
      expect(locked.code).toBe('LOGIN_TEMPORARILY_LOCKED');
      expect(locked.retryAfterSeconds).toBeGreaterThan(0);
      expect(locked.retryAfterSeconds).toBeLessThanOrEqual(120);
      // Во время блокировки пароль даже не проверяется.
      expect(hasher.verify).not.toHaveBeenCalled();
      expect(await metric('auth_login_failures_total', { reason: 'locked' })).toBe(1);
    });

    it('reports a block only after the right password', async () => {
      usersRepository.findCredentialsByEmail.mockResolvedValue(credentials({ status: 'BLOCKED' }));

      hasher.verify.mockResolvedValueOnce(false);
      const wrongPassword = await rejectionOf(
        auth.login({ email: 'player@example.com', password: 'nope' }, CLIENT),
      );
      expect(wrongPassword.code).toBe('INVALID_CREDENTIALS');

      hasher.verify.mockResolvedValueOnce(true);
      const blocked = await rejectionOf(
        auth.login({ email: 'player@example.com', password: PASSWORD }, CLIENT),
      );
      expect(blocked.getStatus()).toBe(403);
      expect(blocked.code).toBe('ACCOUNT_BLOCKED');
      expect(sessions.createSession).not.toHaveBeenCalled();
    });
  });

  describe('refresh', () => {
    it('rotates the token: new token in the same family, old one marked used', async () => {
      const presented = generateRefreshToken();
      sessions.findForRotation.mockResolvedValue(stored());

      const result = await auth.refresh(presented);

      expect(sessions.findForRotation).toHaveBeenCalledWith(TX, hashRefreshToken(presented));
      const inserted = sessions.insertRefreshToken.mock.calls[0]?.[1] as {
        sessionId: string;
        tokenHash: string;
        familyId: string;
      };
      expect(inserted).toMatchObject({ sessionId: 'session-1', familyId: 'family-1' });
      expect(inserted.tokenHash).toBe(hashRefreshToken(result.refreshToken));
      expect(result.refreshToken).not.toBe(presented);
      expect(sessions.markUsed).toHaveBeenCalledWith(TX, 'token-old', 'token-new');
      expect(sessions.touchSession).toHaveBeenCalledWith(
        TX,
        'session-1',
        config.auth.refreshTokenTtlDays,
      );
      expect(result.user).toEqual({ id: USER_ID, email: 'player@example.com', role: 'PLAYER' });
      expect(await metric('auth_refresh_total', { outcome: 'success' })).toBe(1);
    });

    it('detects reuse of a used token: revokes the family and the session', async () => {
      const presented = generateRefreshToken();
      sessions.findForRotation.mockResolvedValue(stored({ used: true }));

      const error = await rejectionOf(auth.refresh(presented));

      expect(error.getStatus()).toBe(401);
      expect(error.code).toBe('REFRESH_TOKEN_REUSED');
      expect(sessions.revokeFamily).toHaveBeenCalledWith(TX, 'family-1');
      expect(sessions.revokeSession).toHaveBeenCalledWith(TX, 'session-1');
      expect(sessions.insertRefreshToken).not.toHaveBeenCalled();
      expect(await metric('auth_refresh_reuse_detected_total')).toBe(1);
      expect(await metric('auth_sessions_revoked_total', { reason: 'reuse' })).toBe(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ securityEvent: 'auth.refresh_reuse_detected', userId: USER_ID }),
        expect.any(String),
      );
      expectNoSecretsInLogs(presented, hashRefreshToken(presented));
    });

    it.each<[string, Partial<StoredRefreshToken> | null]>([
      ['an unknown token', null],
      ['a revoked token', { revoked: true }],
      ['an expired token', { expired: true }],
      ['a token of a revoked session', { sessionRevoked: true }],
      ['a token of an expired session', { sessionExpired: true }],
    ])('rejects %s with INVALID_REFRESH_TOKEN', async (_case, overrides) => {
      sessions.findForRotation.mockResolvedValue(overrides === null ? null : stored(overrides));

      const error = await rejectionOf(auth.refresh(generateRefreshToken()));

      expect(error.getStatus()).toBe(401);
      expect(error.code).toBe('INVALID_REFRESH_TOKEN');
      expect(sessions.insertRefreshToken).not.toHaveBeenCalled();
      expect(sessions.markUsed).not.toHaveBeenCalled();
    });

    it.each([undefined, '', 'short', 'x'.repeat(43) + '='])(
      'rejects a malformed cookie %p without touching the database',
      async (cookie) => {
        const error = await rejectionOf(auth.refresh(cookie));

        expect(error.code).toBe('INVALID_REFRESH_TOKEN');
        expect(sessions.findForRotation).not.toHaveBeenCalled();
      },
    );

    it('rejects a blocked user and revokes the session', async () => {
      sessions.findForRotation.mockResolvedValue(stored({ status: 'BLOCKED' }));

      const error = await rejectionOf(auth.refresh(generateRefreshToken()));

      expect(error.getStatus()).toBe(403);
      expect(error.code).toBe('ACCOUNT_BLOCKED');
      expect(sessions.revokeSession).toHaveBeenCalledWith(TX, 'session-1');
      expect(sessions.insertRefreshToken).not.toHaveBeenCalled();
    });

    it('fails the rotation when the token was used concurrently', async () => {
      sessions.findForRotation.mockResolvedValue(stored());
      sessions.markUsed.mockResolvedValue(false);

      const error = await rejectionOf(auth.refresh(generateRefreshToken()));

      expect(error.code).toBe('INVALID_REFRESH_TOKEN');
      expect(sessions.touchSession).not.toHaveBeenCalled();
    });
  });

  describe('logout', () => {
    it('revokes the session of the presented token', async () => {
      sessions.findForRotation.mockResolvedValue(stored());

      await auth.logout(generateRefreshToken());

      expect(sessions.revokeSession).toHaveBeenCalledWith(TX, 'session-1');
      expect(await metric('auth_sessions_revoked_total', { reason: 'logout' })).toBe(1);
    });

    it('is idempotent for a missing or unknown token', async () => {
      await expect(auth.logout(undefined)).resolves.toBeUndefined();
      sessions.findForRotation.mockResolvedValue(null);
      await expect(auth.logout(generateRefreshToken())).resolves.toBeUndefined();
      expect(sessions.revokeSession).not.toHaveBeenCalled();
    });

    it('revokes every session on logout-all', async () => {
      usersRepository.revokeAllSessions.mockResolvedValue(3);

      await expect(auth.logoutAll(USER_ID)).resolves.toBe(3);

      expect(usersRepository.revokeAllSessions).toHaveBeenCalledWith(TX, USER_ID);
      expect(await metric('auth_sessions_revoked_total', { reason: 'logout_all' })).toBe(3);
    });
  });

  it('returns the profile for me and 401 for a deleted user', async () => {
    users.findById.mockResolvedValueOnce({
      id: USER_ID,
      email: 'player@example.com',
      role: 'PLAYER',
      status: 'ACTIVE',
      createdAt: '2026-12-10T00:00:00.000Z',
    });
    await expect(auth.me(USER_ID)).resolves.toMatchObject({ id: USER_ID, status: 'ACTIVE' });

    users.findById.mockResolvedValueOnce(null);
    expect((await rejectionOf(auth.me(USER_ID))).code).toBe('INVALID_ACCESS_TOKEN');
  });
});
