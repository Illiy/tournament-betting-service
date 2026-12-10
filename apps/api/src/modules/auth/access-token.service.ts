import { randomUUID } from 'node:crypto';

import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { type JwtPayload, sign, TokenExpiredError, verify } from 'jsonwebtoken';

import { isAnyUuid } from '../../common/decorators/validation.decorators';
import { ApiErrorCode, ApiException } from '../../common/filters/api-exception';
import type { AccessTokenClaims } from '../../common/guards/authenticated-user';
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

/** Для кого выпускается access token: пользователь, его роль и сессия (auth_sessions.id). */
export interface AccessTokenSubject {
  id: string;
  role: UserRole;
  sessionId: string;
}

/**
 * Access JWT (§23.6): короткоживущий, HS256, claims sub/iss/aud/iat/exp/jti/role/sid.
 *
 * `sid` — id сессии (auth_sessions), в которой выпущен токен. По нему JwtAuthGuard на каждом
 * запросе проверяет в БД, что сессия не отозвана и не истекла, пользователь не заблокирован и
 * роль не изменилась (§23.12): logout, logout-all и блокировка действуют сразу, а не после exp.
 *
 * Проверка: подпись; алгоритм строго из allowlist (не из заголовка токена — защита от `none`
 * и подмены алгоритма); iss; aud; exp (обязателен) и nbf, если есть; `sub` и `sid` — UUID;
 * `role` — PLAYER или ADMIN; `jti` — непустая строка. Токен без `sid` (формат до v1.4) не
 * принимается. В токене нет персональных данных.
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

  issue(subject: AccessTokenSubject): IssuedAccessToken {
    const tokenId = randomUUID();
    const token = sign({ role: subject.role, sid: subject.sessionId }, this.secret(), {
      algorithm: this.config.auth.jwtAlgorithm,
      issuer: this.config.auth.jwtIssuer,
      audience: this.config.auth.jwtAudience,
      subject: subject.id,
      expiresIn: this.ttlSeconds,
      jwtid: tokenId,
    });
    return { token, expiresIn: this.ttlSeconds, tokenId };
  }

  /**
   * Проверяет подпись и claims токена; любая ошибка — 401 без подробностей причины.
   * Состояние сессии и пользователя проверяет JwtAuthGuard (AccessSessionVerifier).
   */
  verify(token: string): AccessTokenClaims {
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
      throw invalidAccessToken();
    }
    if (typeof payload !== 'object' || payload === null) {
      throw invalidAccessToken();
    }
    const { sub, role, jti, exp, iat, sid } = payload as JwtPayload & {
      role?: unknown;
      sid?: unknown;
    };
    if (
      !isAnyUuid(sub) ||
      // Токен старого формата (без sid) не привязан к сессии и не может быть отозван: отказ.
      !isAnyUuid(sid) ||
      !isUserRole(role) ||
      typeof jti !== 'string' ||
      jti.length === 0 ||
      jti.length > MAX_TOKEN_ID_LENGTH ||
      // jsonwebtoken проверяет exp, только если claim есть: токен без срока жизни не принимаем.
      typeof exp !== 'number' ||
      typeof iat !== 'number'
    ) {
      throw invalidAccessToken();
    }
    return { id: sub.toLowerCase(), role, tokenId: jti, sessionId: sid.toLowerCase() };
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

/** 401 INVALID_ACCESS_TOKEN: клиенту не сообщается, что именно не так с токеном. */
export function invalidAccessToken(): ApiException {
  return new ApiException(
    HttpStatus.UNAUTHORIZED,
    ApiErrorCode.INVALID_ACCESS_TOKEN,
    'Access token is invalid',
  );
}
