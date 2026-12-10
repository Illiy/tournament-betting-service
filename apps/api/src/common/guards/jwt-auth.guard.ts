import { type CanActivate, type ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';

import { AccessTokenService } from '../../modules/auth/access-token.service';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { ApiErrorCode, ApiException } from '../filters/api-exception';
import type { AuthenticatedRequest } from './authenticated-user';

/** Контроллеры без аутентификации по пути: health-пробы оркестратора (§22.5). */
const PUBLIC_CONTROLLER_PATHS = new Set(['health']);

/** Длиннее access token не бывает; длинную строку не отдаём библиотеке JWT. */
const MAX_TOKEN_LENGTH = 4096;

/** `Authorization: Bearer <token>`: схема без учёта регистра, ровно один пробел (RFC 6750). */
const BEARER = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i;

/**
 * Глобальная аутентификация (§23.10): каждый маршрут требует валидный access JWT, кроме
 * помеченных @Public() и health-проб. Проверка без обращения к базе: подпись, алгоритм, iss,
 * aud, exp, sub, role (AccessTokenService). Пользователь — в `request.user`.
 *
 * Исключения проверяются по метаданным контроллера, а не по URL: маршрутизация Express не
 * различает регистр, и сравнение строк пути можно обойти.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly accessTokens: AccessTokenService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') {
      return true;
    }
    if (this.isPublic(context)) {
      return true;
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = request.headers.authorization;
    if (header === undefined || header === '') {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        ApiErrorCode.AUTHENTICATION_REQUIRED,
        'Authentication required',
      );
    }
    const match = header.length <= MAX_TOKEN_LENGTH ? BEARER.exec(header) : null;
    if (!match?.[1]) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        ApiErrorCode.INVALID_ACCESS_TOKEN,
        'Access token is invalid',
      );
    }
    request.user = this.accessTokens.verify(match[1]);
    return true;
  }

  private isPublic(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic === true) {
      return true;
    }
    const controllerPath: unknown = Reflect.getMetadata(PATH_METADATA, context.getClass());
    return typeof controllerPath === 'string' && PUBLIC_CONTROLLER_PATHS.has(controllerPath);
  }
}
