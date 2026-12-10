import { randomUUID } from 'node:crypto';

import { sign } from 'jsonwebtoken';

import { ApiException } from '../../../apps/api/src/common/filters/api-exception';
import type { AppConfig } from '../../../apps/api/src/config/configuration';
import { AccessTokenService } from '../../../apps/api/src/modules/auth/access-token.service';
import { unitConfig } from '../../support/unit';

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const SESSION_ID = '7d444840-9dc0-11d1-b245-5ffdce74fad2';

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

/** §23.6, §23.12: access JWT HS256, проверка alg/iss/aud/exp/sub/role/sid. */
describe('AccessTokenService', () => {
  let config: AppConfig;
  let tokens: AccessTokenService;

  beforeEach(() => {
    config = unitConfig();
    tokens = new AccessTokenService(config);
  });

  /** Токен с теми же секретом, iss и aud, что у сервиса; поля можно переопределить. */
  function forge(
    claims: Record<string, unknown>,
    options: { secret?: string; algorithm?: 'HS256' | 'HS512'; noTimestamp?: boolean } = {},
  ): string {
    const payload: Record<string, unknown> = {
      sub: USER_ID,
      role: 'PLAYER',
      sid: SESSION_ID,
      jti: randomUUID(),
      iss: config.auth.jwtIssuer,
      aud: config.auth.jwtAudience,
      exp: Math.floor(Date.now() / 1000) + 300,
      ...claims,
    };
    // undefined — claim отсутствует в токене.
    for (const [key, value] of Object.entries(payload)) {
      if (value === undefined) {
        delete payload[key];
      }
    }
    return sign(payload, options.secret ?? config.auth.jwtSecret, {
      algorithm: options.algorithm ?? 'HS256',
      noTimestamp: options.noTimestamp ?? false,
    });
  }

  it('issues a token with sub, role, sid, iss, aud, iat, exp and jti, verifiable by the service', () => {
    const issued = tokens.issue({ id: USER_ID, role: 'ADMIN', sessionId: SESSION_ID });

    expect(issued.expiresIn).toBe(config.auth.jwtAccessTtlSeconds);
    const [header, payload] = issued.token
      .split('.')
      .slice(0, 2)
      .map((part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown);
    expect(header).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(payload).toEqual({
      sub: USER_ID,
      role: 'ADMIN',
      sid: SESSION_ID,
      iss: config.auth.jwtIssuer,
      aud: config.auth.jwtAudience,
      jti: issued.tokenId,
      iat: expect.any(Number) as number,
      exp: expect.any(Number) as number,
    });
    const { exp, iat } = payload as { exp: number; iat: number };
    expect(exp - iat).toBe(config.auth.jwtAccessTtlSeconds);
    // В токене нет персональных данных: ни email, ни статуса.
    expect(JSON.stringify(payload)).not.toContain('@');

    expect(tokens.verify(issued.token)).toEqual({
      id: USER_ID,
      role: 'ADMIN',
      tokenId: issued.tokenId,
      sessionId: SESSION_ID,
    });
  });

  it('gives every issued token its own jti, also within one session', () => {
    const first = tokens.issue({ id: USER_ID, role: 'PLAYER', sessionId: SESSION_ID });
    const second = tokens.issue({ id: USER_ID, role: 'PLAYER', sessionId: SESSION_ID });

    expect(first.tokenId).not.toBe(second.tokenId);
    expect(tokens.verify(second.token).sessionId).toBe(SESSION_ID);
  });

  it('accepts a token forged with the right parameters (control for the cases below)', () => {
    expect(tokens.verify(forge({})).id).toBe(USER_ID);
  });

  it('rejects an expired token with ACCESS_TOKEN_EXPIRED', () => {
    const error = errorOf(() => tokens.verify(forge({ exp: Math.floor(Date.now() / 1000) - 10 })));

    expect(error.getStatus()).toBe(401);
    expect(error.code).toBe('ACCESS_TOKEN_EXPIRED');
  });

  it.each<[string, () => string]>([
    ['a wrong signature', () => forge({}, { secret: 'another-secret-0123456789abcdef-xyz' })],
    ['another algorithm (HS512)', () => forge({}, { algorithm: 'HS512' })],
    [
      'alg none',
      () => {
        const encode = (value: unknown): string =>
          Buffer.from(JSON.stringify(value)).toString('base64url');
        const valid = forge({});
        const payload = valid.split('.')[1] ?? '';
        return `${encode({ alg: 'none', typ: 'JWT' })}.${payload}.`;
      },
    ],
    ['a wrong issuer', () => forge({ iss: 'someone-else' })],
    ['a wrong audience', () => forge({ aud: 'another-api' })],
    ['no exp', () => forge({ exp: undefined })],
    ['no iat', () => forge({}, { noTimestamp: true })],
    ['a non-UUID sub', () => forge({ sub: 'admin' })],
    ['the nil UUID as sub', () => forge({ sub: '00000000-0000-0000-0000-000000000000' })],
    // Токен формата до v1.4 (без sid) не привязан к сессии: его нельзя отозвать (§23.12).
    ['no sid (a token of the old format)', () => forge({ sid: undefined })],
    ['a non-UUID sid', () => forge({ sid: 'session-1' })],
    ['the nil UUID as sid', () => forge({ sid: '00000000-0000-0000-0000-000000000000' })],
    ['a numeric sid', () => forge({ sid: 42 })],
    ['an unknown role', () => forge({ role: 'SUPERUSER' })],
    ['no role', () => forge({ role: undefined })],
    ['no jti', () => forge({ jti: undefined })],
    ['a future nbf', () => forge({ nbf: Math.floor(Date.now() / 1000) + 600 })],
    ['garbage', () => 'not-a-jwt'],
  ])('rejects %s with INVALID_ACCESS_TOKEN', (_case, token) => {
    const error = errorOf(() => tokens.verify(token()));

    expect(error.getStatus()).toBe(401);
    expect(error.code).toBe('INVALID_ACCESS_TOKEN');
    // Причина отказа клиенту не раскрывается.
    expect(error.message).toBe('Access token is invalid');
  });

  it('normalizes the subject and the session id to lowercase', () => {
    const claims = tokens.verify(
      forge({ sub: USER_ID.toUpperCase(), sid: SESSION_ID.toUpperCase() }),
    );

    expect(claims.id).toBe(USER_ID);
    expect(claims.sessionId).toBe(SESSION_ID);
  });
});
