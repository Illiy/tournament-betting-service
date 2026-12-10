import { isIP } from 'node:net';

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
  ApiUnsupportedMediaTypeResponse,
} from '@nestjs/swagger';
import type { CookieOptions, Request, Response } from 'express';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { ApiErrorResponseDto, ApiException } from '../../common/filters/api-exception';
import type { AuthenticatedUser } from '../../common/guards/authenticated-user';
import { CSRF_HEADER, CsrfGuard, TrustedOriginGuard } from '../../common/guards/csrf.guard';
import { appConfig } from '../../config/configuration';
import { type AuthResult, AuthService, type ClientInfo } from './auth.service';
import { AuthResponseDto, MeResponseDto } from './dto/auth-response.dto';
import { LoginDto, RegisterDto } from './dto/credentials.dto';
import { RateLimit, RateLimitGuard } from './rate-limit';

/** Refresh cookie видна только auth-endpoint-ам (§23.7). */
export const REFRESH_COOKIE_PATH = '/api/v1/auth';
const USER_AGENT_MAX_LENGTH = 512;
const DAY_MS = 86_400_000;

const csrfHeader = (): MethodDecorator =>
  ApiHeader({
    name: CSRF_HEADER,
    required: true,
    description: 'Защита от CSRF: всегда 1',
    schema: { type: 'string', enum: ['1'] },
  });

@ApiTags('Auth')
@Controller({ path: 'auth', version: '1' })
@UseGuards(RateLimitGuard)
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>,
  ) {}

  @Public()
  @Post('register')
  @RateLimit('register')
  @UseGuards(TrustedOriginGuard)
  @ApiOperation({
    summary: 'Регистрация игрока',
    description:
      'Создаёт пользователя PLAYER и нулевую строку рейтинга в одной транзакции. Refresh token ' +
      'приходит в HttpOnly cookie. Тело — только JSON; Origin браузера — из CORS_ORIGINS.',
  })
  @ApiCreatedResponse({ type: AuthResponseDto })
  @ApiConflictResponse({ type: ApiErrorResponseDto, description: 'EMAIL_ALREADY_REGISTERED' })
  @ApiForbiddenResponse({
    type: ApiErrorResponseDto,
    description: 'CSRF_REJECTED: Origin не из CORS_ORIGINS',
  })
  @ApiUnsupportedMediaTypeResponse({
    type: ApiErrorResponseDto,
    description: 'UNSUPPORTED_MEDIA_TYPE: тело не JSON (например, HTML-форма)',
  })
  @ApiTooManyRequestsResponse({ type: ApiErrorResponseDto, description: 'RATE_LIMITED' })
  async register(
    @Body() body: RegisterDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthResponseDto> {
    return this.respond(response, await this.auth.register(body, clientInfoOf(request)));
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @RateLimit('login')
  @UseGuards(TrustedOriginGuard)
  @ApiOperation({
    summary: 'Вход по email и паролю',
    description: 'Тело — только JSON; Origin браузера — из CORS_ORIGINS.',
  })
  @ApiOkResponse({ type: AuthResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto, description: 'INVALID_CREDENTIALS' })
  @ApiForbiddenResponse({
    type: ApiErrorResponseDto,
    description: 'ACCOUNT_BLOCKED или CSRF_REJECTED (Origin не из CORS_ORIGINS)',
  })
  @ApiUnsupportedMediaTypeResponse({
    type: ApiErrorResponseDto,
    description: 'UNSUPPORTED_MEDIA_TYPE: тело не JSON (например, HTML-форма)',
  })
  @ApiTooManyRequestsResponse({
    type: ApiErrorResponseDto,
    description: 'RATE_LIMITED или LOGIN_TEMPORARILY_LOCKED',
  })
  async login(
    @Body() body: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthResponseDto> {
    return this.respond(response, await this.auth.login(body, clientInfoOf(request)));
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @RateLimit('refresh')
  @UseGuards(CsrfGuard)
  @ApiCookieAuth()
  @csrfHeader()
  @ApiOperation({
    summary: 'Новая пара токенов по refresh cookie',
    description:
      'Ротация: использованный refresh token становится недействительным; повторное его ' +
      'предъявление отзывает всю family и сессию (REFRESH_TOKEN_REUSED).',
  })
  @ApiOkResponse({ type: AuthResponseDto })
  @ApiUnauthorizedResponse({
    type: ApiErrorResponseDto,
    description: 'INVALID_REFRESH_TOKEN или REFRESH_TOKEN_REUSED',
  })
  @ApiForbiddenResponse({
    type: ApiErrorResponseDto,
    description: 'CSRF_REJECTED, ACCOUNT_BLOCKED',
  })
  async refresh(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthResponseDto> {
    try {
      return this.respond(response, await this.auth.refresh(this.refreshCookieOf(request)));
    } catch (error) {
      // Недействительный токен в браузере больше не нужен.
      if (error instanceof ApiException) {
        this.clearRefreshCookie(response);
      }
      throw error;
    }
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(CsrfGuard)
  @ApiCookieAuth()
  @csrfHeader()
  @ApiOperation({ summary: 'Выход: отзыв текущей сессии и удаление cookie' })
  @ApiNoContentResponse()
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.logout(this.refreshCookieOf(request));
    this.clearRefreshCookie(response);
    response.setHeader('Cache-Control', 'no-store');
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Выход со всех устройств: отзыв всех сессий пользователя' })
  @ApiNoContentResponse()
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  async logoutAll(
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.logoutAll(user.id);
    this.clearRefreshCookie(response);
    response.setHeader('Cache-Control', 'no-store');
  }

  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Текущий пользователь' })
  @ApiOkResponse({ type: MeResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  async me(
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) response: Response,
  ): Promise<MeResponseDto> {
    response.setHeader('Cache-Control', 'no-store');
    const profile = await this.auth.me(user.id);
    return {
      id: profile.id,
      email: profile.email,
      role: profile.role,
      status: profile.status,
      createdAt: profile.createdAt,
    };
  }

  private respond(response: Response, result: AuthResult): AuthResponseDto {
    response.cookie(this.config.auth.cookieName, result.refreshToken, {
      ...this.cookieOptions(),
      maxAge: this.config.auth.refreshTokenTtlDays * DAY_MS,
    });
    response.setHeader('Cache-Control', 'no-store');
    return { user: result.user, accessToken: result.accessToken, expiresIn: result.expiresIn };
  }

  private clearRefreshCookie(response: Response): void {
    response.clearCookie(this.config.auth.cookieName, this.cookieOptions());
  }

  private cookieOptions(): CookieOptions {
    return {
      httpOnly: true,
      secure: this.config.auth.cookieSecure,
      sameSite: this.config.auth.cookieSameSite,
      path: REFRESH_COOKIE_PATH,
    };
  }

  private refreshCookieOf(request: Request): string | undefined {
    const cookies = request.cookies as Record<string, unknown> | undefined;
    const value = cookies?.[this.config.auth.cookieName];
    return typeof value === 'string' ? value : undefined;
  }
}

/** User-Agent (≤512) и IP клиента для auth_sessions; неизвестные значения — null. */
export const clientInfoOf = (request: Request): ClientInfo => {
  const userAgent = request.headers['user-agent'];
  const ip = request.ip;
  return {
    userAgent: typeof userAgent === 'string' ? userAgent.slice(0, USER_AGENT_MAX_LENGTH) : null,
    ipAddress: typeof ip === 'string' && isIP(ip) !== 0 ? ip : null,
  };
};
