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
import { describeError } from '../utils/sanitize.util';

interface ErrorBody {
  statusCode: number;
  error: string;
  message: string;
  requestId?: string;
}

/**
 * Единый формат ошибок HTTP API. Внутренние детали (SQL, адреса, стек)
 * клиенту не возвращаются — только в лог, без секретов.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(
    private readonly metrics: MetricsService,
    @InjectPinoLogger(AllExceptionsFilter.name) private readonly logger: PinoLogger,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Request & { id?: string }>();
    const response = http.getResponse<Response>();
    const requestId = typeof request.id === 'string' ? request.id : undefined;

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      response.status(status).json(body(status, messageOf(exception), requestId));
      return;
    }

    // Ошибка разбора тела запроса (размер, кодировка, JSON): вина клиента, а не сервиса.
    const clientError = clientRequestErrorOf(exception);
    if (clientError) {
      response
        .status(clientError.status)
        .json(body(clientError.status, clientError.message, requestId));
      return;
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
      response
        .status(HttpStatus.SERVICE_UNAVAILABLE)
        .json(body(HttpStatus.SERVICE_UNAVAILABLE, 'Service temporarily unavailable', requestId));
      return;
    }

    this.metrics.unhandledErrors.inc({ source: 'http' });
    this.logger.error(
      { ...describeError(exception), errorCode: ErrorCode.UNEXPECTED_ERROR },
      'Unhandled HTTP error',
    );
    response
      .status(HttpStatus.INTERNAL_SERVER_ERROR)
      .json(body(HttpStatus.INTERNAL_SERVER_ERROR, 'Internal server error', requestId));
  }
}

/** Сообщения для ошибок разбора тела запроса (body-parser, поле `type`). */
const CLIENT_REQUEST_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  'entity.too.large': 'Request body is too large',
  'entity.parse.failed': 'Request body is malformed',
  'entity.verify.failed': 'Request body is malformed',
  'encoding.unsupported': 'Unsupported content encoding',
  'charset.unsupported': 'Unsupported charset',
  'parameters.too.many': 'Too many parameters',
  'request.aborted': 'Request aborted',
  'request.size.invalid': 'Request size did not match content length',
};

interface ClientRequestError {
  status: number;
  message: string;
}

/**
 * Ошибки body-parser создаются пакетом http-errors: статус 4xx в поле `status`
 * и `expose: true` (сообщение можно показать клиенту). Возвращаем этот статус
 * вместо 500 и не считаем такую ошибку необработанной.
 */
function clientRequestErrorOf(exception: unknown): ClientRequestError | undefined {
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
  const message =
    (typeof type === 'string' ? CLIENT_REQUEST_ERROR_MESSAGES[type] : undefined) ??
    reasonPhrase(code);
  return { status: code, message };
}

function body(statusCode: number, message: string, requestId: string | undefined): ErrorBody {
  return {
    statusCode,
    error: reasonPhrase(statusCode),
    message,
    ...(requestId ? { requestId } : {}),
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

function reasonPhrase(statusCode: number): string {
  const name = HttpStatus[statusCode];
  if (typeof name !== 'string') {
    // Статуса нет в перечислении Nest (например, 431 от http-errors) — берём фразу Node.js.
    return STATUS_CODES[statusCode] ?? 'Error';
  }
  return name
    .toLowerCase()
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
