import { type ArgumentsHost, BadRequestException, NotFoundException } from '@nestjs/common';
import type { PinoLogger } from 'nestjs-pino';

import { AllExceptionsFilter } from '../../../src/common/filters/all-exceptions.filter';
import { Prisma } from '../../../src/infrastructure/database/generated/prisma/client';
import { MetricsService } from '../../../src/infrastructure/metrics/metrics.service';
import { metricValue } from '../../support/metrics';

function host(request: { id?: unknown }) {
  const response = { status: jest.fn(), json: jest.fn() };
  response.status.mockReturnValue(response);
  const argumentsHost = {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ArgumentsHost;
  return { argumentsHost, response };
}

/** Единый формат ошибок API без внутренних деталей (§10, §22.10). */
describe('AllExceptionsFilter', () => {
  let metrics: MetricsService;
  let logger: { error: jest.Mock };
  let filter: AllExceptionsFilter;

  beforeEach(() => {
    metrics = new MetricsService();
    logger = { error: jest.fn() };
    filter = new AllExceptionsFilter(metrics, logger as unknown as PinoLogger);
  });

  it('returns an HTTP exception with its status and message', () => {
    const { argumentsHost, response } = host({ id: 'req-1' });

    filter.catch(new BadRequestException('X-Player-Id header must be a UUID'), argumentsHost);

    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({
      statusCode: 400,
      error: 'Bad Request',
      message: 'X-Player-Id header must be a UUID',
      requestId: 'req-1',
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('joins a list of validation messages', () => {
    const { argumentsHost, response } = host({});

    filter.catch(new BadRequestException(['first is wrong', 'second is wrong']), argumentsHost);

    expect(response.json).toHaveBeenCalledWith({
      statusCode: 400,
      error: 'Bad Request',
      message: 'first is wrong; second is wrong',
    });
  });

  it('keeps the standard reason phrase of other statuses', () => {
    const { argumentsHost, response } = host({});

    filter.catch(new NotFoundException('Cannot GET /api/v1/missing'), argumentsHost);

    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 404, error: 'Not Found' }),
    );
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
      error: 'Service Unavailable',
      message: 'Service temporarily unavailable',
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
      error: 'Internal Server Error',
      message: 'Internal server error',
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
});
