import { randomUUID } from 'node:crypto';

import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { type JwtPayload, sign, TokenExpiredError, verify } from 'jsonwebtoken';

import { isAnyUuid } from '../../common/decorators/validation.decorators';
import { ApiErrorCode, ApiException } from '../../common/filters/api-exception';
import type { AuthenticatedUser } from '../../common/guards/authenticated-user';
import { appConfig } from '../../config/configuration';
import { isUserRole, type UserRole } from '../users/user.types';

/** Длина `jti`: UUID; более длинное значение — не наш токен. */
const MAX_TOKEN_ID_LENGTH = 64;

export interface IssuedAccessToken {
  token: string;
  /** Срок жизни, секунды (поле expiresIn ответа, §23.5). */
  expiresIn: number;
  tokenId: string;
}

/**
 * Access JWT (§23.6): короткоживущий, HS256, claims sub/iss/aud/iat/exp/jti/role.
 *
 * Проверка: подпись; алгоритм строго из allowlist (не из заголовка токена — защита от `none`
 * и подмены алгоритма); iss; aud; exp (обязателен) и nbf, если есть; `sub` — UUID;
 * `role` — PLAYER или ADMIN; `jti` — непустая строка. В токене нет персональных данных.
 *
 * Подпись и проверка — библиотека jsonwebtoken (на ней же построен @nestjs/jwt; сам @nestjs/jwt 12
 * распространяется только как ESM, и Jest на Node 22 загрузить его не может).
 */
@Injectable()
export class AccessTokenService {
  constructor(@Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>) {}

  get ttlSeconds(): number {
    return this.config.auth.jwtAccessTtlSeconds;
  }

  issue(user: { id: string; role: UserRole }): IssuedAccessToken {
    const tokenId = randomUUID();
    const token = sign({ role: user.role }, this.secret(), {
      algorithm: this.config.auth.jwtAlgorithm,
      issuer: this.config.auth.jwtIssuer,
      audience: this.config.auth.jwtAudience,
      subject: user.id,
      expiresIn: this.ttlSeconds,
      jwtid: tokenId,
    });
    return { token, expiresIn: this.ttlSeconds, tokenId };
  }

  /** Проверяет токен и возвращает identity; любая ошибка — 401 без подробностей причины. */
  verify(token: string): AuthenticatedUser {
    let payload: string | JwtPayload;
    try {
      payload = verify(token, this.secret(), {
        algorithms: [this.config.auth.jwtAlgorithm],
        issuer: this.config.auth.jwtIssuer,
        audience: this.config.auth.jwtAudience,
      });
    } catch (error) {
      if (error instanceof TokenExpiredError) {
        throw new ApiException(
          HttpStatus.UNAUTHORIZED,
          ApiErrorCode.ACCESS_TOKEN_EXPIRED,
          'Access token has expired',
        );
      }
      throw invalidToken();
    }
    if (typeof payload !== 'object' || payload === null) {
      throw invalidToken();
    }
    const { sub, role, jti, exp, iat } = payload as JwtPayload & { role?: unknown };
    if (
      !isAnyUuid(sub) ||
      !isUserRole(role) ||
      typeof jti !== 'string' ||
      jti.length === 0 ||
      jti.length > MAX_TOKEN_ID_LENGTH ||
      // jsonwebtoken проверяет exp, только если claim есть: токен без срока жизни не принимаем.
      typeof exp !== 'number' ||
      typeof iat !== 'number'
    ) {
      throw invalidToken();
    }
    return { id: sub.toLowerCase(), role, tokenId: jti };
  }

  private secret(): string {
    const secret = this.config.auth.jwtSecret;
    if (!secret) {
      // Секрет обязателен только API-процессу (§33.2); без него токены не выпускаются.
      throw new Error('JWT_SECRET is not configured for this process');
    }
    return secret;
  }
}

function invalidToken(): ApiException {
  return new ApiException(
    HttpStatus.UNAUTHORIZED,
    ApiErrorCode.INVALID_ACCESS_TOKEN,
    'Access token is invalid',
  );
}
