import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { STATUS_CODES } from 'node:http';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { classifyDatabaseError } from '../../infrastructure/database/database-errors';
import { MetricsService } from '../../infrastructure/metrics/metrics.service';
import { ErrorCode } from '../exceptions/error-codes';
import { UNSUPPORTED_BODY_TYPE_ERROR } from '../middleware/require-json-body.middleware';
import { describeError } from '../utils/sanitize.util';
import {
  type ApiErrorBody,
  ApiErrorCode,
  type ApiErrorDetail,
  ApiException,
} from './api-exception';

/** Ошибка, приведённая к единому формату; requestId добавляется при ответе. */
interface MappedError {
  statusCode: number;
  code: string;
  message: string;
  details: readonly ApiErrorDetail[];
  retryAfterSeconds?: number;
  /** Запрос отклонён до маршрута (тело: размер, тип, JSON) — pino-http его не журналировал. */
  rejectedBeforeRouting?: true;
}

/** Код по умолчанию для HTTP-статуса исключения без собственного кода (§26.5). */
const DEFAULT_CODES: Readonly<Record<number, ApiErrorCode>> = {
  400: ApiErrorCode.VALIDATION_ERROR,
  401: ApiErrorCode.AUTHENTICATION_REQUIRED,
  403: ApiErrorCode.FORBIDDEN,
  404: ApiErrorCode.NOT_FOUND,
  405: ApiErrorCode.METHOD_NOT_ALLOWED,
  409: ApiErrorCode.CONFLICT,
  413: ApiErrorCode.PAYLOAD_TOO_LARGE,
  415: ApiErrorCode.UNSUPPORTED_MEDIA_TYPE,
  422: ApiErrorCode.UNPROCESSABLE_ENTITY,
  429: ApiErrorCode.RATE_LIMITED,
  500: ApiErrorCode.INTERNAL_ERROR,
  503: ApiErrorCode.SERVICE_UNAVAILABLE,
};

const INTERNAL_ERROR_MESSAGE = 'Internal server error';
const UNAVAILABLE_MESSAGE = 'Service temporarily unavailable';

/**
 * Единый формат ошибок HTTP API (§26.5):
 * `{ statusCode, code, message, details: [{ field, reason }], requestId }` — для всех ошибок,
 * включая ошибки разбора тела, маршрутизации, аутентификации и недоступность базы.
 * Внутренние детали (SQL, адреса, стек, claims JWT) клиенту не возвращаются — только в лог,
 * без секретов.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(
    private readonly metrics: MetricsService,
    @InjectPinoLogger(AllExceptionsFilter.name) private readonly logger: PinoLogger,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Request & { id?: unknown }>();
    const response = http.getResponse<Response>();
    const requestId = typeof request?.id === 'string' ? request.id : null;

    const error = this.map(exception);
    if (response.headersSent) {
      // Ответ уже начат (например, оборвался поток): второй ответ отправить нельзя.
      this.logger.warn(
        { ...describeError(exception), statusCode: error.statusCode },
        'Error after the response was sent',
      );
      return;
    }
    if (error.rejectedBeforeRouting) {
      // Строка журнала вместо pino-http: его middleware до такого запроса не дошёл.
      this.logger.warn(
        {
          req: { id: requestId, method: request?.method, url: request?.originalUrl },
          res: { statusCode: error.statusCode },
          correlationId: requestId,
          errorCode: error.code,
        },
        'HTTP request rejected before routing',
      );
    }
    if (error.retryAfterSeconds !== undefined) {
      response.setHeader('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterSeconds))));
    }
    const body: ApiErrorBody = {
      statusCode: error.statusCode,
      code: error.code,
      message: error.message,
      details: [...error.details],
      requestId,
    };
    response.status(error.statusCode).json(body);
  }

  private map(exception: unknown): MappedError {
    if (exception instanceof ApiException) {
      const statusCode = exception.getStatus();
      return {
        statusCode,
        code: exception.code,
        message: exception.message,
        details: exception.details,
        retryAfterSeconds: exception.retryAfterSeconds,
      };
    }

    if (exception instanceof HttpException) {
      const statusCode = exception.getStatus();
      if (statusCode >= 500) {
        // Текст 5xx-исключения может содержать внутренние детали: клиенту — общий текст.
        this.logger.error(
          { ...describeError(exception), statusCode, errorCode: ErrorCode.UNEXPECTED_ERROR },
          'HTTP exception with a server error status',
        );
        return {
          statusCode,
          code: DEFAULT_CODES[statusCode] ?? ApiErrorCode.INTERNAL_ERROR,
          message: statusCode === 503 ? UNAVAILABLE_MESSAGE : INTERNAL_ERROR_MESSAGE,
          details: [],
        };
      }
      return {
        statusCode,
        code: DEFAULT_CODES[statusCode] ?? codeOfStatus(statusCode),
        message: messageOf(exception),
        details: [],
      };
    }

    // Ошибка разбора тела запроса (размер, кодировка, JSON): вина клиента, а не сервиса.
    const clientError = clientRequestErrorOf(exception);
    if (clientError) {
      return clientError;
    }

    const databaseError = classifyDatabaseError(exception);
    if (databaseError === 'unavailable' || databaseError === 'timeout') {
      const unavailable = databaseError === 'unavailable';
      this.logger.error(
        {
          ...describeError(exception),
          errorCode: unavailable ? ErrorCode.DATABASE_UNAVAILABLE : ErrorCode.DATABASE_TIMEOUT,
        },
        unavailable ? 'Database unavailable' : 'Database query timed out',
      );
      return {
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        code: ApiErrorCode.SERVICE_UNAVAILABLE,
        message: UNAVAILABLE_MESSAGE,
        details: [],
      };
    }

    this.metrics.unhandledErrors.inc({ source: 'http' });
    this.logger.error(
      { ...describeError(exception), errorCode: ErrorCode.UNEXPECTED_ERROR },
      'Unhandled HTTP error',
    );
    return {
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      code: ApiErrorCode.INTERNAL_ERROR,
      message: INTERNAL_ERROR_MESSAGE,
      details: [],
    };
  }
}

/** Код и текст ошибок разбора тела запроса (body-parser, поле `type`). */
const CLIENT_REQUEST_ERRORS: Readonly<Record<string, { code: ApiErrorCode; message: string }>> = {
  'entity.too.large': {
    code: ApiErrorCode.PAYLOAD_TOO_LARGE,
    message: 'Request body is too large',
  },
  'entity.parse.failed': {
    code: ApiErrorCode.MALFORMED_JSON,
    message: 'Request body is malformed',
  },
  'entity.verify.failed': {
    code: ApiErrorCode.MALFORMED_JSON,
    message: 'Request body is malformed',
  },
  'encoding.unsupported': {
    code: ApiErrorCode.UNSUPPORTED_MEDIA_TYPE,
    message: 'Unsupported content encoding',
  },
  'charset.unsupported': {
    code: ApiErrorCode.UNSUPPORTED_MEDIA_TYPE,
    message: 'Unsupported charset',
  },
  // Не body-parser, а requireJsonBody: тело не JSON (§26.4).
  [UNSUPPORTED_BODY_TYPE_ERROR]: {
    code: ApiErrorCode.UNSUPPORTED_MEDIA_TYPE,
    message: 'Request body must be JSON (Content-Type: application/json)',
  },
  'parameters.too.many': { code: ApiErrorCode.PAYLOAD_TOO_LARGE, message: 'Too many parameters' },
  'request.aborted': { code: ApiErrorCode.VALIDATION_ERROR, message: 'Request aborted' },
  'request.size.invalid': {
    code: ApiErrorCode.VALIDATION_ERROR,
    message: 'Request size did not match content length',
  },
};

/**
 * Ошибки body-parser создаются пакетом http-errors: статус 4xx в поле `status`
 * и `expose: true` (сообщение можно показать клиенту). Возвращаем этот статус
 * вместо 500 и не считаем такую ошибку необработанной.
 */
function clientRequestErrorOf(exception: unknown): MappedError | undefined {
  if (typeof exception !== 'object' || exception === null) {
    return undefined;
  }
  const { status, statusCode, expose, type } = exception as {
    status?: unknown;
    statusCode?: unknown;
    expose?: unknown;
    type?: unknown;
  };
  const code = typeof status === 'number' ? status : statusCode;
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 400 || code > 499) {
    return undefined;
  }
  if (expose !== true) {
    return undefined;
  }
  const known = typeof type === 'string' ? CLIENT_REQUEST_ERRORS[type] : undefined;
  return {
    statusCode: code,
    code: known?.code ?? DEFAULT_CODES[code] ?? codeOfStatus(code),
    message: known?.message ?? reasonPhrase(code),
    details: [],
    rejectedBeforeRouting: true,
  };
}

function messageOf(exception: HttpException): string {
  const response = exception.getResponse();
  if (typeof response === 'string') {
    return response;
  }
  const message = (response as { message?: unknown }).message;
  if (Array.isArray(message)) {
    return message.map(String).join('; ');
  }
  return typeof message === 'string' ? message : exception.message;
}

/** UPPER_SNAKE-имя статуса из перечисления Nest (например, 431 → REQUEST_HEADER_FIELDS_TOO_LARGE). */
function codeOfStatus(statusCode: number): string {
  const name = HttpStatus[statusCode];
  if (typeof name === 'string') {
    return name;
  }
  return reasonPhrase(statusCode)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_');
}

function reasonPhrase(statusCode: number): string {
  return STATUS_CODES[statusCode] ?? 'Error';
}
