import { Controller, type ExecutionContext, Get } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { sign } from 'jsonwebtoken';
import type { PinoLogger } from 'nestjs-pino';

import { PlayerHeaderTestMode } from '../../../apps/api/src/common/decorators/player-header-test-mode.decorator';
import { Public } from '../../../apps/api/src/common/decorators/public.decorator';
import { Roles } from '../../../apps/api/src/common/decorators/roles.decorator';
import { ApiException } from '../../../apps/api/src/common/filters/api-exception';
import type { AuthenticatedRequest } from '../../../apps/api/src/common/guards/authenticated-user';
import { CsrfGuard } from '../../../apps/api/src/common/guards/csrf.guard';
import { JwtAuthGuard } from '../../../apps/api/src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../apps/api/src/common/guards/roles.guard';
import type { PrismaService } from '../../../apps/api/src/infrastructure/database/prisma.service';
import { MetricsService } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import {
  type AccessSessionState,
  AccessSessionVerifier,
  accessDecisionOf,
  accessDenialException,
} from '../../../apps/api/src/modules/auth/access-session.verifier';
import { AccessTokenService } from '../../../apps/api/src/modules/auth/access-token.service';
import {
  ACCESS_DENIAL_REASONS,
  type AccessDenialReason,
  AuthMetrics,
} from '../../../apps/api/src/modules/auth/auth.metrics';
import { metricValue } from '../../support/metrics';
import { unitConfig } from '../../support/unit';

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const SESSION_ID = '7d444840-9dc0-11d1-b245-5ffdce74fad2';

@Controller('things')
class ThingsController {
  @Get()
  list(): void {}

  @Public()
  @Get('public')
  open(): void {}

  @Roles('ADMIN')
  @Get('admin')
  admin(): void {}

  @PlayerHeaderTestMode()
  @Get('by-header')
  byHeader(): void {}
}

@Controller('health')
class FakeHealthController {
  @Get('live')
  live(): void {}
}

function context(
  controller: new () => object,
  handler: string,
  request: Partial<AuthenticatedRequest>,
): ExecutionContext {
  const prototype = controller.prototype as Record<string, unknown>;
  return {
    getType: () => 'http',
    getClass: () => controller,
    getHandler: () => prototype[handler],
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function errorOf(action: () => unknown): ApiException {
  try {
    action();
  } catch (error) {
    if (error instanceof ApiException) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected an ApiException');
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected a rejection');
    },
    (error: unknown) => error,
  );
}

async function apiRejectionOf(promise: Promise<unknown>): Promise<ApiException> {
  const error = await rejectionOf(promise);
  if (!(error instanceof ApiException)) {
    throw new Error(`Expected an ApiException, got ${String(error)}`);
  }
  return error;
}

const ACTIVE_SESSION: AccessSessionState = {
  role: 'PLAYER',
  status: 'ACTIVE',
  revoked: false,
  expired: false,
};

/**
 * PrismaService без PostgreSQL: запрос проверки сессии возвращает заданную строку (или ничего).
 * Тест видит SQL и параметры запроса.
 */
function fakeDatabase() {
  let row: AccessSessionState | null = ACTIVE_SESSION;
  let failure: Error | null = null;
  const queryRaw = jest.fn((_sql: TemplateStringsArray, ..._values: unknown[]) =>
    failure ? Promise.reject(failure) : Promise.resolve(row ? [row] : []),
  );
  return {
    prisma: { api: { $queryRaw: queryRaw } } as unknown as PrismaService,
    queryRaw,
    returns(next: AccessSessionState | null): void {
      row = next;
    },
    fails(error: Error): void {
      failure = error;
    },
  };
}

/** §23.10, §23.12: аутентификация по умолчанию с проверкой сессии в БД, RBAC и CSRF. */
describe('IAM guards', () => {
  const config = unitConfig({ CORS_ORIGINS: 'http://localhost:5173,https://admin.example.com' });
  const tokens = new AccessTokenService(config);
  const reflector = new Reflector();

  describe('JwtAuthGuard', () => {
    let database: ReturnType<typeof fakeDatabase>;
    let metrics: MetricsService;
    let logger: { warn: jest.Mock };
    let guard: JwtAuthGuard;
    let verifier: AccessSessionVerifier;

    beforeEach(() => {
      database = fakeDatabase();
      metrics = new MetricsService();
      logger = { warn: jest.fn() };
      verifier = new AccessSessionVerifier(
        database.prisma,
        new AuthMetrics(metrics),
        logger as unknown as PinoLogger,
      );
      guard = new JwtAuthGuard(reflector, tokens, verifier, config);
    });

    const bearer = (role: 'PLAYER' | 'ADMIN' = 'PLAYER') =>
      tokens.issue({ id: USER_ID, role, sessionId: SESSION_ID });
    const requestWith = (token: string): Partial<AuthenticatedRequest> => ({
      headers: { authorization: `Bearer ${token}` },
    });
    const denied = async (reason: AccessDenialReason) =>
      metricValue(await metrics.render(), 'auth_access_denied_total', { reason });

    it('requires a token on every route by default', async () => {
      const error = await apiRejectionOf(
        guard.canActivate(context(ThingsController, 'list', { headers: {} })),
      );

      expect(error.getStatus()).toBe(401);
      expect(error.code).toBe('AUTHENTICATION_REQUIRED');
      expect(database.queryRaw).not.toHaveBeenCalled();
    });

    describe('X-Player-Id test mode (§10.1)', () => {
      const PLAYER_HEADER = { 'x-player-id': USER_ID };
      const withTestMode = (enabled: boolean) =>
        new JwtAuthGuard(
          reflector,
          tokens,
          verifier,
          unitConfig({ LEADERBOARD_PLAYER_HEADER_TEST_MODE: String(enabled) }),
        );

      it('lets a marked route through with X-Player-Id and no token, without a user', async () => {
        const request: Partial<AuthenticatedRequest> = { headers: PLAYER_HEADER };

        await expect(
          withTestMode(true).canActivate(context(ThingsController, 'byHeader', request)),
        ).resolves.toBe(true);

        expect(request.user).toBeUndefined();
        expect(database.queryRaw).not.toHaveBeenCalled();
      });

      it.each<[string, boolean, string, Record<string, string>]>([
        ['the mode is off', false, 'byHeader', PLAYER_HEADER],
        ['the route is not marked', true, 'list', PLAYER_HEADER],
        ['there is no X-Player-Id', true, 'byHeader', {}],
      ])('requires a token when %s', async (_case, enabled, handler, headers) => {
        const error = await apiRejectionOf(
          withTestMode(enabled).canActivate(context(ThingsController, handler, { headers })),
        );

        expect(error.getStatus()).toBe(401);
        expect(error.code).toBe('AUTHENTICATION_REQUIRED');
      });

      it('checks a present Authorization header as usual: a bad token is not bypassed', async () => {
        const error = await apiRejectionOf(
          withTestMode(true).canActivate(
            context(ThingsController, 'byHeader', {
              headers: { ...PLAYER_HEADER, authorization: 'Bearer not-a-token' },
            }),
          ),
        );

        expect(error.getStatus()).toBe(401);
        expect(error.code).toBe('INVALID_ACCESS_TOKEN');
      });
    });

    it('lets @Public() routes and health probes through without a token or a query', async () => {
      await expect(
        guard.canActivate(context(ThingsController, 'open', { headers: {} })),
      ).resolves.toBe(true);
      await expect(
        guard.canActivate(context(FakeHealthController, 'live', { headers: {} })),
      ).resolves.toBe(true);
      expect(database.queryRaw).not.toHaveBeenCalled();
    });

    it('checks the session in one query and puts the verified identity into request.user', async () => {
      const { token, tokenId } = bearer();
      const request = requestWith(token);

      await expect(guard.canActivate(context(ThingsController, 'list', request))).resolves.toBe(
        true,
      );

      expect(request.user).toEqual({
        id: USER_ID,
        role: 'PLAYER',
        tokenId,
        sessionId: SESSION_ID,
      });
      // Ровно один запрос на аутентифицированный запрос, без кеша.
      expect(database.queryRaw).toHaveBeenCalledTimes(1);
      const [sql, ...values] = database.queryRaw.mock.calls[0] as [TemplateStringsArray, string];
      // Значения из токена — параметры запроса, не часть текста SQL.
      expect(values).toEqual([SESSION_ID, USER_ID]);
      const text = sql.join('$');
      expect(text).toMatch(/FROM auth_sessions s\s+JOIN users u ON u\.id = s\.user_id/);
      expect(text).toMatch(/WHERE s\.id = \$::uuid AND s\.user_id = \$::uuid/);
      expect(text).toContain('s.revoked_at IS NOT NULL AS revoked');
      expect(text).toContain('s.expires_at <= NOW() AS expired');
    });

    it('queries the database again on every request: a revocation is seen at once', async () => {
      const { token } = bearer();

      await guard.canActivate(context(ThingsController, 'list', requestWith(token)));
      database.returns({ ...ACTIVE_SESSION, revoked: true });
      const error = await apiRejectionOf(
        guard.canActivate(context(ThingsController, 'list', requestWith(token))),
      );

      expect(error.code).toBe('SESSION_REVOKED');
      expect(database.queryRaw).toHaveBeenCalledTimes(2);
    });

    it.each<[string, AccessSessionState | null, number, string, AccessDenialReason]>([
      [
        'an unknown session (or a session of another user)',
        null,
        401,
        'INVALID_ACCESS_TOKEN',
        'unknown_session',
      ],
      [
        'a revoked session (logout, logout-all)',
        { ...ACTIVE_SESSION, revoked: true },
        401,
        'SESSION_REVOKED',
        'session_revoked',
      ],
      [
        'an expired session',
        { ...ACTIVE_SESSION, expired: true },
        401,
        'SESSION_REVOKED',
        'session_expired',
      ],
      [
        'a blocked user',
        { ...ACTIVE_SESSION, status: 'BLOCKED', revoked: true },
        403,
        'ACCOUNT_BLOCKED',
        'account_blocked',
      ],
      [
        'a role changed in the database',
        { ...ACTIVE_SESSION, role: 'ADMIN' },
        403,
        'ROLE_CHANGED',
        'role_changed',
      ],
    ])('rejects a valid signature with %s', async (_case, state, status, code, reason) => {
      database.returns(state);
      const { token } = bearer();
      const request = requestWith(token);

      const error = await apiRejectionOf(
        guard.canActivate(context(ThingsController, 'list', request)),
      );

      expect(error.getStatus()).toBe(status);
      expect(error.code).toBe(code);
      expect(request.user).toBeUndefined();
      expect(await denied(reason)).toBe(1);
      for (const other of ACCESS_DENIAL_REASONS.filter((value) => value !== reason)) {
        expect(await denied(other)).toBe(0);
      }
      expect(logger.warn).toHaveBeenCalledWith(
        {
          securityEvent: 'auth.access_denied',
          reason,
          userId: USER_ID,
          sessionId: SESSION_ID,
        },
        expect.any(String),
      );
      // Токен в логи не попадает.
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(token);
    });

    it('rejects an ADMIN token of a user who is a PLAYER in the database', async () => {
      database.returns({ ...ACTIVE_SESSION, role: 'PLAYER' });
      const request = requestWith(bearer('ADMIN').token);

      const error = await apiRejectionOf(
        guard.canActivate(context(ThingsController, 'admin', request)),
      );

      expect(error.getStatus()).toBe(403);
      expect(error.code).toBe('ROLE_CHANGED');
      expect(request.user).toBeUndefined();
    });

    it('rejects a token without sid before touching the database', async () => {
      // Токен формата до v1.4: подпись, iss, aud и срок верны, но `sid` нет.
      const legacy = sign({ role: 'PLAYER' }, config.auth.jwtSecret, {
        algorithm: 'HS256',
        issuer: config.auth.jwtIssuer,
        audience: config.auth.jwtAudience,
        subject: USER_ID,
        expiresIn: 300,
        jwtid: 'legacy-token',
      });

      const error = await apiRejectionOf(
        guard.canActivate(context(ThingsController, 'list', requestWith(legacy))),
      );

      expect(error.getStatus()).toBe(401);
      expect(error.code).toBe('INVALID_ACCESS_TOKEN');
      expect(database.queryRaw).not.toHaveBeenCalled();
    });

    it('fails closed when the database is unavailable', async () => {
      const outage = new Error('connect ECONNREFUSED');
      database.fails(outage);
      const request = requestWith(bearer().token);

      await expect(
        rejectionOf(guard.canActivate(context(ThingsController, 'list', request))),
      ).resolves.toBe(outage);
      expect(request.user).toBeUndefined();
    });

    it.each(['Basic dXNlcjpwYXNz', 'Bearer', 'Bearer  two spaces', `Bearer ${'a'.repeat(5000)}`])(
      'rejects a malformed Authorization header %p',
      async (authorization) => {
        const error = await apiRejectionOf(
          guard.canActivate(context(ThingsController, 'list', { headers: { authorization } })),
        );

        expect(error.getStatus()).toBe(401);
        expect(error.code).toBe('INVALID_ACCESS_TOKEN');
        expect(database.queryRaw).not.toHaveBeenCalled();
      },
    );
  });

  describe('accessDecisionOf', () => {
    it.each<[string, AccessSessionState | null, 'PLAYER' | 'ADMIN', AccessDenialReason | null]>([
      ['an active session with the same role', ACTIVE_SESSION, 'PLAYER', null],
      ['an active ADMIN session', { ...ACTIVE_SESSION, role: 'ADMIN' }, 'ADMIN', null],
      ['no session', null, 'PLAYER', 'unknown_session'],
      ['a revoked session', { ...ACTIVE_SESSION, revoked: true }, 'PLAYER', 'session_revoked'],
      ['an expired session', { ...ACTIVE_SESSION, expired: true }, 'PLAYER', 'session_expired'],
      ['a blocked user', { ...ACTIVE_SESSION, status: 'BLOCKED' }, 'PLAYER', 'account_blocked'],
      ['a downgraded role', ACTIVE_SESSION, 'ADMIN', 'role_changed'],
      ['an upgraded role', { ...ACTIVE_SESSION, role: 'ADMIN' }, 'PLAYER', 'role_changed'],
      // Порядок: блокировка важнее отзыва (блокировка отзывает сессии), отзыв — смены роли.
      [
        'a blocked user with a revoked session',
        { ...ACTIVE_SESSION, status: 'BLOCKED', revoked: true },
        'PLAYER',
        'account_blocked',
      ],
      [
        'a revoked session with a changed role',
        { ...ACTIVE_SESSION, role: 'ADMIN', revoked: true },
        'PLAYER',
        'session_revoked',
      ],
      [
        'an expired session with a changed role',
        { ...ACTIVE_SESSION, role: 'ADMIN', expired: true },
        'PLAYER',
        'session_expired',
      ],
    ])('decides on %s', (_case, state, role, reason) => {
      expect(accessDecisionOf(state, { role })).toEqual(
        reason === null ? { allowed: true } : { allowed: false, reason },
      );
    });
  });

  describe('accessDenialException', () => {
    it.each<[AccessDenialReason, number, string, string]>([
      ['unknown_session', 401, 'INVALID_ACCESS_TOKEN', 'Access token is invalid'],
      ['session_revoked', 401, 'SESSION_REVOKED', 'Session has been revoked or has expired'],
      ['session_expired', 401, 'SESSION_REVOKED', 'Session has been revoked or has expired'],
      ['account_blocked', 403, 'ACCOUNT_BLOCKED', 'Account is blocked'],
      ['role_changed', 403, 'ROLE_CHANGED', 'User role has changed, refresh the access token'],
    ])('answers %s with %i %s', (reason, status, code, message) => {
      const error = accessDenialException(reason);

      expect(error.getStatus()).toBe(status);
      expect(error.code).toBe(code);
      expect(error.message).toBe(message);
      expect(error.details).toEqual([]);
    });

    it('covers every denial reason', () => {
      for (const reason of ACCESS_DENIAL_REASONS) {
        expect(accessDenialException(reason)).toBeInstanceOf(ApiException);
      }
    });
  });

  describe('RolesGuard', () => {
    const guard = new RolesGuard(reflector);
    const user = (role: 'PLAYER' | 'ADMIN') => ({
      user: { id: USER_ID, role, tokenId: 'jti', sessionId: SESSION_ID },
    });

    it('forbids a PLAYER on an ADMIN route', () => {
      const error = errorOf(() =>
        guard.canActivate(context(ThingsController, 'admin', user('PLAYER'))),
      );

      expect(error.getStatus()).toBe(403);
      expect(error.code).toBe('FORBIDDEN');
    });

    it('allows an ADMIN on an ADMIN route and anyone on a route without roles', () => {
      expect(guard.canActivate(context(ThingsController, 'admin', user('ADMIN')))).toBe(true);
      expect(guard.canActivate(context(ThingsController, 'list', user('PLAYER')))).toBe(true);
    });

    it('answers 401 when a role is required but nobody is authenticated', () => {
      expect(errorOf(() => guard.canActivate(context(ThingsController, 'admin', {}))).code).toBe(
        'AUTHENTICATION_REQUIRED',
      );
    });
  });

  describe('CsrfGuard', () => {
    const guard = new CsrfGuard(config);
    const run = (headers: Record<string, string>) =>
      guard.canActivate(context(ThingsController, 'list', { headers }));

    it('accepts the marker header with an allowed or absent Origin', () => {
      expect(run({ 'x-csrf-protection': '1' })).toBe(true);
      expect(run({ 'x-csrf-protection': '1', origin: 'https://admin.example.com' })).toBe(true);
    });

    it.each([
      [{}],
      [{ 'x-csrf-protection': '0' }],
      [{ 'x-csrf-protection': '1', origin: 'https://evil.example.com' }],
      [{ 'x-csrf-protection': '1', origin: 'null' }],
    ])('rejects %p with 403 CSRF_REJECTED', (headers) => {
      const error = errorOf(() => run(headers));

      expect(error.getStatus()).toBe(403);
      expect(error.code).toBe('CSRF_REJECTED');
    });
  });
});
