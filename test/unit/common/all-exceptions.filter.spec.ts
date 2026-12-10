import {
  type ArgumentsHost,
  BadRequestException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { PinoLogger } from 'nestjs-pino';

import { AllExceptionsFilter } from '../../../apps/api/src/common/filters/all-exceptions.filter';
import { requireJsonBody } from '../../../apps/api/src/common/middleware/require-json-body.middleware';
import {
  ApiErrorCode,
  ApiException,
  validationException,
} from '../../../apps/api/src/common/filters/api-exception';
import { Prisma } from '../../../apps/api/src/infrastructure/database/generated/prisma/client';
import { MetricsService } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import { metricValue } from '../../support/metrics';

function host(
  request: { id?: unknown; method?: string; originalUrl?: string },
  headersSent = false,
) {
  const response = {
    status: jest.fn(),
    json: jest.fn(),
    setHeader: jest.fn(),
    headersSent,
  };
  response.status.mockReturnValue(response);
  const argumentsHost = {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ArgumentsHost;
  return { argumentsHost, response };
}

/** Единый формат ошибок API без внутренних деталей (§26.5). */
describe('AllExceptionsFilter', () => {
  let metrics: MetricsService;
  let logger: { error: jest.Mock; warn: jest.Mock };
  let filter: AllExceptionsFilter;

  beforeEach(() => {
    metrics = new MetricsService();
    logger = { error: jest.fn(), warn: jest.fn() };
    filter = new AllExceptionsFilter(metrics, logger as unknown as PinoLogger);
  });

  it('returns an API exception with its code, message and details', () => {
    const { argumentsHost, response } = host({ id: 'req-1' });

    filter.catch(
      validationException([{ field: 'email', reason: 'IS_EMAIL' }], 'Request validation failed'),
      argumentsHost,
    );

    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details: [{ field: 'email', reason: 'IS_EMAIL' }],
      requestId: 'req-1',
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('sets Retry-After for a rate limit error', () => {
    const { argumentsHost, response } = host({ id: 'req-rl' });

    filter.catch(
      new ApiException(
        429,
        ApiErrorCode.RATE_LIMITED,
        'Too many requests, try again later',
        [],
        42,
      ),
      argumentsHost,
    );

    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '42');
    expect(response.json).toHaveBeenCalledWith({
      statusCode: 429,
      code: 'RATE_LIMITED',
      message: 'Too many requests, try again later',
      details: [],
      requestId: 'req-rl',
    });
  });

  it('maps a plain HTTP exception to the default code of its status', () => {
    const { argumentsHost, response } = host({});

    filter.catch(new BadRequestException(['first is wrong', 'second is wrong']), argumentsHost);
    filter.catch(new NotFoundException('Cannot GET /api/v1/missing'), argumentsHost);

    expect(response.json).toHaveBeenNthCalledWith(1, {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'first is wrong; second is wrong',
      details: [],
      requestId: null,
    });
    expect(response.json).toHaveBeenNthCalledWith(2, {
      statusCode: 404,
      code: 'NOT_FOUND',
      message: 'Cannot GET /api/v1/missing',
      details: [],
      requestId: null,
    });
  });

  it('hides the text of a 5xx HTTP exception', () => {
    const { argumentsHost, response } = host({ id: 'req-5xx' });

    filter.catch(new ServiceUnavailableException('pool exhausted at 10.0.0.7'), argumentsHost);
    filter.catch(new HttpException('secret internals', 500), argumentsHost);

    expect(response.json).toHaveBeenNthCalledWith(1, {
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Service temporarily unavailable',
      details: [],
      requestId: 'req-5xx',
    });
    expect(response.json).toHaveBeenNthCalledWith(2, {
      statusCode: 500,
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
      details: [],
      requestId: 'req-5xx',
    });
    expect(JSON.stringify(response.json.mock.calls)).not.toContain('10.0.0.7');
  });

  it('answers 503 when PostgreSQL is unavailable, without driver details', () => {
    const { argumentsHost, response } = host({ id: 'req-2' });
    const error = new Prisma.PrismaClientInitializationError(
      "Can't reach database server at postgres:5432 (postgresql://bets:s3cr3t@postgres:5432/bets)",
      '7.10.1',
    );

    filter.catch(error, argumentsHost);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.json).toHaveBeenCalledWith({
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Service temporarily unavailable',
      details: [],
      requestId: 'req-2',
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('s3cr3t');
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 'DATABASE_UNAVAILABLE' }),
      'Database unavailable',
    );
  });

  it('hides an unexpected error behind 500 and counts it', async () => {
    const { argumentsHost, response } = host({ id: 'req-3' });

    filter.catch(new Error('relation "player_scores" does not exist'), argumentsHost);

    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith({
      statusCode: 500,
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
      details: [],
      requestId: 'req-3',
    });
    expect(
      metricValue(await metrics.render(), 'app_unhandled_errors_total', { source: 'http' }),
    ).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 'UNEXPECTED_ERROR', errorName: 'Error' }),
      'Unhandled HTTP error',
    );
  });

  it('does not answer twice when the response has already been sent', () => {
    const { argumentsHost, response } = host({ id: 'req-sent' }, true);

    filter.catch(new Error('stream broke'), argumentsHost);

    expect(response.status).not.toHaveBeenCalled();
    expect(response.json).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 500 }),
      'Error after the response was sent',
    );
  });

  /** Ошибка body-parser в форме пакета http-errors (express.json). */
  function bodyParserError(status: number, type: string, expose = status < 500): Error {
    return Object.assign(new Error(`body-parser ${type}`), {
      status,
      statusCode: status,
      expose,
      type,
    });
  }

  it.each([
    [413, 'entity.too.large', 'PAYLOAD_TOO_LARGE', 'Request body is too large'],
    [400, 'entity.parse.failed', 'MALFORMED_JSON', 'Request body is malformed'],
    [415, 'charset.unsupported', 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported charset'],
    [415, 'encoding.unsupported', 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported content encoding'],
  ])(
    'answers %i for a body-parser %s error without counting it',
    async (status, type, code, message) => {
      const { argumentsHost, response } = host({
        id: 'req-4',
        method: 'POST',
        originalUrl: '/api/v1/auth/login',
      });

      filter.catch(bodyParserError(status, type), argumentsHost);

      expect(response.status).toHaveBeenCalledWith(status);
      expect(response.json).toHaveBeenCalledWith({
        statusCode: status,
        code,
        message,
        details: [],
        requestId: 'req-4',
      });
      expect(logger.error).not.toHaveBeenCalled();
      // pino-http подключён после парсеров тела и такой запрос не видел: строка — от фильтра.
      expect(logger.warn).toHaveBeenCalledWith(
        {
          req: { id: 'req-4', method: 'POST', url: '/api/v1/auth/login' },
          res: { statusCode: status },
          correlationId: 'req-4',
          errorCode: code,
        },
        'HTTP request rejected before routing',
      );
      expect(
        metricValue(await metrics.render(), 'app_unhandled_errors_total', { source: 'http' }),
      ).toBe(0);
    },
  );

  it('answers 415 for a non-JSON body rejected by requireJsonBody (only status, no statusCode)', () => {
    const { argumentsHost, response } = host({ id: 'req-form' });
    const next = jest.fn();
    requireJsonBody()(
      {
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '9' },
        is: (type: string) => (type === 'application/json' ? false : null),
      } as never,
      {} as never,
      next,
    );

    filter.catch(next.mock.calls[0]?.[0], argumentsHost);

    expect(response.json).toHaveBeenCalledWith({
      statusCode: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Request body must be JSON (Content-Type: application/json)',
      details: [],
      requestId: 'req-form',
    });
  });

  it('does not log ordinary API errors as rejected before routing', () => {
    const { argumentsHost } = host({ id: 'req-api' });

    filter.catch(new NotFoundException(), argumentsHost);

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('uses the standard reason phrase for an unknown client error type', () => {
    const { argumentsHost, response } = host({});

    filter.catch(bodyParserError(431, 'headers.too.large'), argumentsHost);

    expect(response.json).toHaveBeenCalledWith({
      statusCode: 431,
      code: 'REQUEST_HEADER_FIELDS_TOO_LARGE',
      message: 'Request Header Fields Too Large',
      details: [],
      requestId: null,
    });
  });

  it('keeps 500 for an error that is not exposed to the client', async () => {
    const { argumentsHost, response } = host({});

    filter.catch(bodyParserError(400, 'stream.encoding.set', false), argumentsHost);
    filter.catch(bodyParserError(500, 'stream.not.readable'), argumentsHost);

    expect(response.status).toHaveBeenNthCalledWith(1, 500);
    expect(response.status).toHaveBeenNthCalledWith(2, 500);
    expect(
      metricValue(await metrics.render(), 'app_unhandled_errors_total', { source: 'http' }),
    ).toBe(2);
  });

  it('answers 503 when a query hits the lock or statement timeout', () => {
    const { argumentsHost, response } = host({ id: 'req-5' });
    const error = new Prisma.PrismaClientKnownRequestError(
      'canceling statement due to lock timeout',
      {
        code: 'P2010',
        clientVersion: '7.10.1',
        meta: { driverAdapterError: { cause: { originalCode: '55P03', kind: 'postgres' } } },
      },
    );

    filter.catch(error, argumentsHost);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.json).toHaveBeenCalledWith({
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Service temporarily unavailable',
      details: [],
      requestId: 'req-5',
    });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 'DATABASE_TIMEOUT' }),
      'Database query timed out',
    );
  });
});
