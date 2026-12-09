import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { classifyDatabaseError } from '../../infrastructure/database/database-errors';
import { MetricsService } from '../../infrastructure/metrics/metrics.service';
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

    if (classifyDatabaseError(exception) === 'unavailable') {
      this.logger.error(
        { ...describeError(exception), errorCode: 'DATABASE_UNAVAILABLE' },
        'Database unavailable',
      );
      response
        .status(HttpStatus.SERVICE_UNAVAILABLE)
        .json(body(HttpStatus.SERVICE_UNAVAILABLE, 'Service temporarily unavailable', requestId));
      return;
    }

    this.metrics.unhandledErrors.inc({ source: 'http' });
    this.logger.error(
      { ...describeError(exception), errorCode: 'UNEXPECTED_ERROR' },
      'Unhandled HTTP error',
    );
    response
      .status(HttpStatus.INTERNAL_SERVER_ERROR)
      .json(body(HttpStatus.INTERNAL_SERVER_ERROR, 'Internal server error', requestId));
  }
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
    return 'Error';
  }
  return name
    .toLowerCase()
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
