import { HttpException, HttpStatus } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';

/** Деталь ошибки: поле и стабильный код причины (§26.5). Значение поля в ответ не попадает. */
export interface ApiErrorDetail {
  field: string;
  reason: string;
}

/** Единый формат ошибки HTTP API (§26.5): одинаковый для всех статусов. */
export interface ApiErrorBody {
  statusCode: number;
  code: string;
  message: string;
  details: ApiErrorDetail[];
  /** Значение X-Request-Id ответа; null, если запрос не получил идентификатор. */
  requestId: string | null;
}

/**
 * Стабильные коды ошибок HTTP API. Клиенты ветвятся по `code`, а не по тексту `message`.
 * Значения — UPPER_SNAKE и не меняются между версиями.
 */
export const ApiErrorCode = {
  // 400
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  MALFORMED_JSON: 'MALFORMED_JSON',
  // 401
  AUTHENTICATION_REQUIRED: 'AUTHENTICATION_REQUIRED',
  INVALID_ACCESS_TOKEN: 'INVALID_ACCESS_TOKEN',
  ACCESS_TOKEN_EXPIRED: 'ACCESS_TOKEN_EXPIRED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  INVALID_REFRESH_TOKEN: 'INVALID_REFRESH_TOKEN',
  REFRESH_TOKEN_REUSED: 'REFRESH_TOKEN_REUSED',
  /** Сессия access token (claim `sid`) отозвана (logout, logout-all, блокировка) или истекла. */
  SESSION_REVOKED: 'SESSION_REVOKED',
  // 403
  FORBIDDEN: 'FORBIDDEN',
  ACCOUNT_BLOCKED: 'ACCOUNT_BLOCKED',
  /** Роль пользователя в БД изменилась после выпуска access token: нужен refresh или вход. */
  ROLE_CHANGED: 'ROLE_CHANGED',
  PLAYER_ID_MISMATCH: 'PLAYER_ID_MISMATCH',
  CSRF_REJECTED: 'CSRF_REJECTED',
  // 404
  NOT_FOUND: 'NOT_FOUND',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  EVENT_NOT_FOUND: 'EVENT_NOT_FOUND',
  // 405, 409, 413, 415, 422
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  CONFLICT: 'CONFLICT',
  EMAIL_ALREADY_REGISTERED: 'EMAIL_ALREADY_REGISTERED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  UNPROCESSABLE_ENTITY: 'UNPROCESSABLE_ENTITY',
  // 429
  RATE_LIMITED: 'RATE_LIMITED',
  LOGIN_TEMPORARILY_LOCKED: 'LOGIN_TEMPORARILY_LOCKED',
  // 5xx
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  DATA_INTEGRITY_ERROR: 'DATA_INTEGRITY_ERROR',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
} as const;
export type ApiErrorCode = (typeof ApiErrorCode)[keyof typeof ApiErrorCode];

/** Стабильные коды причин в `details[].reason`, которые формирует сам сервис. */
export const ApiErrorReason = {
  REQUIRED: 'REQUIRED',
  INVALID_UUID: 'INVALID_UUID',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MUST_BE_OBJECT: 'MUST_BE_OBJECT',
  ARRAY_MAX_SIZE: 'ARRAY_MAX_SIZE',
} as const;

/**
 * Ошибка API с кодом и деталями. Фильтр AllExceptionsFilter отдаёт её клиенту как есть:
 * текст `message` должен быть безопасен для показа (без SQL, claims и внутренних деталей).
 */
export class ApiException extends HttpException {
  constructor(
    status: HttpStatus,
    readonly code: ApiErrorCode,
    message: string,
    readonly details: readonly ApiErrorDetail[] = [],
    /** Значение заголовка Retry-After для 429/503, секунды. */
    readonly retryAfterSeconds?: number,
  ) {
    super({ statusCode: status, code, message, details }, status);
  }
}

/** 400 VALIDATION_ERROR с деталями по полям. */
export function validationException(
  details: readonly ApiErrorDetail[],
  message = 'Request validation failed',
): ApiException {
  return new ApiException(HttpStatus.BAD_REQUEST, ApiErrorCode.VALIDATION_ERROR, message, details);
}

export class ApiErrorDetailDto {
  @ApiProperty({ example: 'email' })
  field!: string;

  @ApiProperty({ example: 'IS_EMAIL', description: 'Стабильный код нарушенного ограничения' })
  reason!: string;
}

/** Схема ошибки для OpenAPI (§26.5). */
export class ApiErrorResponseDto {
  @ApiProperty({ example: 400 })
  statusCode!: number;

  @ApiProperty({ example: 'VALIDATION_ERROR', description: 'Стабильный код ошибки' })
  code!: string;

  @ApiProperty({ example: 'Request validation failed' })
  message!: string;

  @ApiProperty({ type: [ApiErrorDetailDto] })
  details!: ApiErrorDetailDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'f0c8b7c2-1a52-4bd8-9c2b-7d3e3b8a1c55',
    description: 'Значение заголовка X-Request-Id: связывает ответ с логами',
  })
  requestId!: string | null;
}
