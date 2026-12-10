import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { type DynamicModule, Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { LoggerModule as PinoLoggerModule } from 'nestjs-pino';
import type { DestinationStream } from 'pino';

import { appConfig } from '../../config/configuration';

/** Допустимый входящий X-Request-Id: без пробелов и управляющих символов, разумной длины. */
const REQUEST_ID_PATTERN = /^[\w.:-]{1,128}$/;

/**
 * Идентификатор запроса (§26.5): допустимый X-Request-Id клиента или новый UUID; ставит
 * заголовок X-Request-Id ответа. Повторный вызов возвращает уже назначенный идентификатор.
 */
export function assignRequestId(request: IncomingMessage, response: ServerResponse): string {
  if (typeof request.id === 'string') {
    return request.id;
  }
  const header = request.headers['x-request-id'];
  const requestId =
    typeof header === 'string' && REQUEST_ID_PATTERN.test(header) ? header : randomUUID();
  response.setHeader('X-Request-Id', requestId);
  request.id = requestId;
  return requestId;
}

/**
 * Назначает идентификатор до всех остальных middleware. pino-http подключается позже
 * парсеров тела, поэтому без этого у запроса, отклонённого до маршрута (413, 415, битый
 * JSON), не было бы ни requestId в ответе об ошибке, ни X-Request-Id. pino-http берёт уже
 * назначенный req.id и не создаёт другой.
 */
export function requestIdMiddleware(): RequestHandler {
  return (request: Request, response: Response, next: NextFunction): void => {
    assignRequestId(request, response);
    next();
  };
}

/**
 * Куда писать логи. По умолчанию — stdout. Провайдер с этим токеном регистрируют тесты
 * (читают записи из памяти и проверяют их содержимое, §22.11) и CLI-скрипты (пишут
 * в stderr, потому что stdout занят результатом).
 */
export const LOG_DESTINATION = Symbol('LOG_DESTINATION');

/**
 * Структурированные JSON-логи через Pino (§22.2):
 * timestamp (UTC, ISO), level (текстом), message, service, environment, context;
 * для HTTP — req.id и correlationId (оба — значение X-Request-Id); для сообщений RabbitMQ
 * поля eventId/eventType/betId/playerId/correlationId добавляет consumer.
 */
@Module({})
export class LoggerModule {
  /**
   * Вызывается в декораторе AppModule (и тестовых модулях), то есть после загрузки
   * всех классов: nestjs-pino создаёт провайдеры @InjectPinoLogger(context) именно
   * в момент forRoot, поэтому вызов на уровне модуля этого файла пропустил бы их.
   */
  static forRoot(): DynamicModule {
    return {
      module: LoggerModule,
      imports: [
        PinoLoggerModule.forRootAsync({
          inject: [appConfig.KEY, { token: LOG_DESTINATION, optional: true }],
          useFactory: (config: ConfigType<typeof appConfig>, destination?: DestinationStream) => {
            const options = {
              level: config.logLevel,
              messageKey: 'message',
              errorKey: 'error',
              base: { service: config.serviceName, environment: config.nodeEnv },
              timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
              formatters: {
                level: (label: string) => ({ level: label }),
              },
              // Секреты и персональные данные запросов в лог не попадают (§22.10).
              redact: {
                paths: [
                  'req.headers.authorization',
                  'req.headers.cookie',
                  'req.headers["proxy-authorization"]',
                  'res.headers["set-cookie"]',
                ],
                censor: '[REDACTED]',
              },
              genReqId: assignRequestId,
              customProps: (request: IncomingMessage) => ({
                correlationId: (request as IncomingMessage & { id?: string }).id,
              }),
              serializers: {
                req: (request: { id?: string; method?: string; url?: string }) => ({
                  id: request.id,
                  method: request.method,
                  url: request.url,
                }),
                res: (response: { statusCode?: number }) => ({ statusCode: response.statusCode }),
              },
              customLogLevel: (
                _request: IncomingMessage,
                response: ServerResponse,
                error?: Error,
              ) => {
                if (error || response.statusCode >= 500) {
                  return 'error';
                }
                return response.statusCode >= 400 ? 'warn' : 'info';
              },
              customSuccessMessage: () => 'HTTP request completed',
              customErrorMessage: () => 'HTTP request failed',
              customAttributeKeys: { responseTime: 'durationMs' },
              // Пробы health не засоряют лог.
              autoLogging: {
                ignore: (request: IncomingMessage) => request.url?.startsWith('/health') ?? false,
              },
            };
            return { pinoHttp: destination ? [options, destination] : options };
          },
        }),
      ],
    };
  }
}
