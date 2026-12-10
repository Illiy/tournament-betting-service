import {
  type CanActivate,
  type ExecutionContext,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import type { ConfigType } from '@nestjs/config';
import { Reflector } from '@nestjs/core';

import { appConfig } from '../../config/configuration';
import { AccessSessionVerifier } from '../../modules/auth/access-session.verifier';
import { AccessTokenService, invalidAccessToken } from '../../modules/auth/access-token.service';
import { PLAYER_HEADER_TEST_MODE_KEY } from '../decorators/player-header-test-mode.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { ApiErrorCode, ApiException } from '../filters/api-exception';
import { PLAYER_ID_HEADER } from '../pipes/player-id-header.pipe';
import type { AuthenticatedRequest } from './authenticated-user';

/** Контроллеры без аутентификации по пути: health-пробы оркестратора (§22.5). */
const PUBLIC_CONTROLLER_PATHS = new Set(['health']);

/** Длиннее access token не бывает; длинную строку не отдаём библиотеке JWT. */
const MAX_TOKEN_LENGTH = 4096;

/** `Authorization: Bearer <token>`: схема без учёта регистра, ровно один пробел (RFC 6750). */
const BEARER = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i;

/**
 * Глобальная аутентификация (§23.10, §23.12): каждый маршрут требует валидный access JWT, кроме
 * помеченных @Public() и health-проб.
 *
 * 1. Подпись и claims без обращения к базе: алгоритм, iss, aud, exp, sub, role, jti, sid
 *    (AccessTokenService). Токен без `sid` отклоняется.
 * 2. Один запрос к БД (AccessSessionVerifier): сессия `sid` существует, не отозвана и не истекла,
 *    пользователь ACTIVE, роль в БД совпадает с ролью токена. Так logout, logout-all, блокировка
 *    и смена роли действуют сразу на все запросы, а не после exp токена.
 *
 * Пользователь с проверенной ролью — в `request.user`; RolesGuard использует эту роль.
 * Исключения проверяются по метаданным контроллера, а не по URL: маршрутизация Express не
 * различает регистр, и сравнение строк пути можно обойти.
 *
 * Тестовый режим LEADERBOARD_PLAYER_HEADER_TEST_MODE (§10.1; в production не включается):
 * маршрут с @PlayerHeaderTestMode() пропускается без токена, если пришёл X-Player-Id, и
 * `request.user` не ставится. Запрос с заголовком Authorization проверяется как обычно.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly accessTokens: AccessTokenService,
    private readonly sessions: AccessSessionVerifier,
    @Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') {
      return true;
    }
    if (this.isPublic(context)) {
      return true;
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = request.headers.authorization;
    if (header === undefined || header === '') {
      if (this.playerHeaderTestMode(context, request)) {
        return true;
      }
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        ApiErrorCode.AUTHENTICATION_REQUIRED,
        'Authentication required',
      );
    }
    const match = header.length <= MAX_TOKEN_LENGTH ? BEARER.exec(header) : null;
    if (!match?.[1]) {
      throw invalidAccessToken();
    }
    const claims = this.accessTokens.verify(match[1]);
    request.user = await this.sessions.authenticate(claims);
    return true;
  }

  /** Запрос тестового режима: режим включён, маршрут помечен и X-Player-Id передан. */
  private playerHeaderTestMode(context: ExecutionContext, request: AuthenticatedRequest): boolean {
    return (
      this.config.leaderboard.playerHeaderTestMode &&
      this.reflector.get<boolean | undefined>(PLAYER_HEADER_TEST_MODE_KEY, context.getHandler()) ===
        true &&
      request.headers[PLAYER_ID_HEADER.toLowerCase()] !== undefined
    );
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
