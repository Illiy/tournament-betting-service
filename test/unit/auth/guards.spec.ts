import { Controller, type ExecutionContext, Get } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { Public } from '../../../apps/api/src/common/decorators/public.decorator';
import { Roles } from '../../../apps/api/src/common/decorators/roles.decorator';
import { ApiException } from '../../../apps/api/src/common/filters/api-exception';
import type { AuthenticatedRequest } from '../../../apps/api/src/common/guards/authenticated-user';
import { CsrfGuard } from '../../../apps/api/src/common/guards/csrf.guard';
import { JwtAuthGuard } from '../../../apps/api/src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../apps/api/src/common/guards/roles.guard';
import { AccessTokenService } from '../../../apps/api/src/modules/auth/access-token.service';
import { unitConfig } from '../../support/unit';

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';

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

/** §23.10: аутентификация по умолчанию, RBAC и CSRF cookie-endpoint-ов. */
describe('IAM guards', () => {
  const config = unitConfig({ CORS_ORIGINS: 'http://localhost:5173,https://admin.example.com' });
  const tokens = new AccessTokenService(config);
  const reflector = new Reflector();

  describe('JwtAuthGuard', () => {
    const guard = new JwtAuthGuard(reflector, tokens);

    it('requires a token on every route by default', () => {
      const error = errorOf(() =>
        guard.canActivate(context(ThingsController, 'list', { headers: {} })),
      );

      expect(error.getStatus()).toBe(401);
      expect(error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('lets @Public() routes and health probes through without a token', () => {
      expect(guard.canActivate(context(ThingsController, 'open', { headers: {} }))).toBe(true);
      expect(guard.canActivate(context(FakeHealthController, 'live', { headers: {} }))).toBe(true);
    });

    it('puts the verified identity into request.user', () => {
      const { token, tokenId } = tokens.issue({ id: USER_ID, role: 'PLAYER' });
      const request: Partial<AuthenticatedRequest> = {
        headers: { authorization: `Bearer ${token}` },
      };

      expect(guard.canActivate(context(ThingsController, 'list', request))).toBe(true);
      expect(request.user).toEqual({ id: USER_ID, role: 'PLAYER', tokenId });
    });

    it.each(['Basic dXNlcjpwYXNz', 'Bearer', 'Bearer  two spaces', `Bearer ${'a'.repeat(5000)}`])(
      'rejects a malformed Authorization header %p',
      (authorization) => {
        const error = errorOf(() =>
          guard.canActivate(context(ThingsController, 'list', { headers: { authorization } })),
        );

        expect(error.getStatus()).toBe(401);
        expect(error.code).toBe('INVALID_ACCESS_TOKEN');
      },
    );
  });

  describe('RolesGuard', () => {
    const guard = new RolesGuard(reflector);
    const user = (role: 'PLAYER' | 'ADMIN') => ({ user: { id: USER_ID, role, tokenId: 'jti' } });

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
