import { Test, type TestingModule } from '@nestjs/testing';
import type { ConsumeMessage } from 'amqplib';

import { ErrorCode } from '../../../src/common/exceptions/error-codes';
import {
  BetNotFoundError,
  BusinessConflictError,
} from '../../../src/common/exceptions/event-processing.exceptions';
import { Prisma } from '../../../src/infrastructure/database/generated/prisma/client';
import { LoggerModule } from '../../../src/infrastructure/logger/logger.module';
import { MetricsService } from '../../../src/infrastructure/metrics/metrics.service';
import { HEADERS, QUEUES } from '../../../src/infrastructure/rabbitmq/rabbitmq.constants';
import {
  type MessageControls,
  type MessageHandler,
  RabbitMQService,
} from '../../../src/infrastructure/rabbitmq/rabbitmq.service';
import { BetRollbackConsumer } from '../../../src/modules/events/consumers/bet-rollback.consumer';
import { BetSettledConsumer } from '../../../src/modules/events/consumers/bet-settled.consumer';
import { BetSettledEventDto } from '../../../src/modules/events/dto/bet-settled-event.dto';
import { BetRollbackHandler } from '../../../src/modules/events/handlers/bet-rollback.handler';
import { BetSettledHandler } from '../../../src/modules/events/handlers/bet-settled.handler';
import { CurrencyConverterService } from '../../../src/modules/scoring/currency-converter.service';
import { capturedLogs, logCaptureModule } from '../../support/log-capture';
import { metricValue } from '../../support/metrics';
import { unitConfigModule } from '../../support/unit';

const settled = {
  eventId: 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e',
  eventType: 'bet.settled',
  eventVersion: 1,
  occurredAt: '2026-12-10T10:00:01.000Z',
  betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
  playerId: '550e8400-e29b-41d4-a716-446655440000',
  currency: 'EUR',
  stake: '50.00',
  winAmount: '120.50',
  settledAt: '2026-12-10T10:00:00.000Z',
};

const rollback = {
  eventId: '9c31b7e3-56d0-4db6-9a20-6a8bdb9a0021',
  eventType: 'bet.rollback',
  eventVersion: 2,
  occurredAt: '2026-12-10T10:05:00.000Z',
  betId: settled.betId,
  playerId: settled.playerId,
};

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

interface MessageOptions {
  headers?: Record<string, unknown>;
  properties?: Record<string, unknown>;
  raw?: string;
}

function message(payload: unknown, options: MessageOptions = {}): ConsumeMessage {
  return {
    content: Buffer.from(options.raw ?? JSON.stringify(payload), 'utf8'),
    fields: {
      deliveryTag: 1,
      redelivered: false,
      exchange: 'bet.events',
      routingKey: 'bet.settled',
      consumerTag: 'unit-test',
    },
    properties: { headers: options.headers ?? {}, ...options.properties },
  } as unknown as ConsumeMessage;
}

type Controls = { [K in keyof MessageControls]: jest.Mock };

/**
 * Решения consumer'а (§8.3, §8.4, §21.10): ACK после COMMIT и для дубликата,
 * ограниченный retry для временных ошибок, reject в DLQ для постоянных и конфликтов.
 */
describe('BetEventConsumer', () => {
  let moduleRef: TestingModule;
  const logs = capturedLogs;
  let metrics: MetricsService;
  let rabbitmq: {
    consume: jest.Mock<Promise<void>, [string, MessageHandler]>;
    publishRetry: jest.Mock;
  };
  let settledHandler: { handle: jest.Mock };
  let rollbackHandler: { handle: jest.Mock };

  beforeEach(async () => {
    logs.clear();
    rabbitmq = {
      consume: jest.fn<Promise<void>, [string, MessageHandler]>(),
      publishRetry: jest.fn().mockResolvedValue(undefined),
    };
    settledHandler = { handle: jest.fn().mockResolvedValue({ outcome: 'processed' }) };
    rollbackHandler = { handle: jest.fn().mockResolvedValue({ outcome: 'processed' }) };

    moduleRef = await Test.createTestingModule({
      imports: [unitConfigModule(), logCaptureModule(logs), LoggerModule.forRoot()],
      providers: [
        BetSettledConsumer,
        BetRollbackConsumer,
        MetricsService,
        CurrencyConverterService,
        { provide: RabbitMQService, useValue: rabbitmq },
        { provide: BetSettledHandler, useValue: settledHandler },
        { provide: BetRollbackHandler, useValue: rollbackHandler },
      ],
    }).compile();
    await moduleRef.init();
    metrics = moduleRef.get(MetricsService);
  });

  afterEach(async () => {
    await moduleRef.close();
  });

  /** Обработчик сообщений, который consumer зарегистрировал для очереди. */
  function consumerOf(queue: string): MessageHandler {
    const registration = rabbitmq.consume.mock.calls.find(([name]) => name === queue);
    if (!registration) {
      throw new Error(`No consumer registered for ${queue}`);
    }
    return registration[1];
  }

  async function deliver(queue: string, msg: ConsumeMessage): Promise<Controls> {
    const controls: Controls = { ack: jest.fn(), reject: jest.fn(), requeue: jest.fn() };
    await consumerOf(queue)(msg, controls);
    return controls;
  }

  async function metric(name: string, labels: Record<string, string>): Promise<number | undefined> {
    return metricValue(await metrics.render(), name, labels);
  }

  function expectOnly(controls: Controls, settle: keyof Controls): void {
    for (const [name, mock] of Object.entries(controls)) {
      expect([name, mock.mock.calls.length]).toEqual([name, name === settle ? 1 : 0]);
    }
  }

  it('subscribes to both queues on startup', () => {
    expect(rabbitmq.consume.mock.calls.map(([queue]) => queue).sort()).toEqual([
      QUEUES.rollback,
      QUEUES.settled,
    ]);
  });

  describe('success', () => {
    it('passes the validated event to the handler and ACKs after it returns', async () => {
      const controls = await deliver(QUEUES.settled, message(settled));

      expect(settledHandler.handle).toHaveBeenCalledTimes(1);
      const [event] = settledHandler.handle.mock.calls[0] as [unknown];
      expect(event).toBeInstanceOf(BetSettledEventDto);
      expect(event).toEqual(settled);
      expectOnly(controls, 'ack');
    });

    it('counts and logs the processed event with its context', async () => {
      await deliver(
        QUEUES.settled,
        message(settled, {
          headers: { [HEADERS.traceparent]: `00-${TRACE_ID}-00f067aa0ba902b7-01` },
        }),
      );

      expect(await metric('bet_events_received_total', { event_type: 'bet.settled' })).toBe(1);
      expect(await metric('bet_events_processed_total', { event_type: 'bet.settled' })).toBe(1);
      expect(
        await metric('bet_event_processing_duration_seconds_count', {
          event_type: 'bet.settled',
          outcome: 'processed',
        }),
      ).toBe(1);
      expect(logs.withMessage('Bet settlement processed')).toEqual([
        expect.objectContaining({
          level: 'info',
          service: 'tournament-betting-unit',
          eventType: 'bet.settled',
          eventId: settled.eventId,
          betId: settled.betId,
          playerId: settled.playerId,
          // Продюсер не передал correlationId: цепочку связывает eventId.
          correlationId: settled.eventId,
          traceId: TRACE_ID,
          retryAttempt: 0,
          redelivered: false,
          durationMs: expect.any(Number),
          timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
        }),
      ]);
    });

    it('uses the AMQP correlationId, then messageId, as the correlation ID', async () => {
      await deliver(QUEUES.settled, message(settled, { properties: { correlationId: 'chain-1' } }));
      await deliver(QUEUES.settled, message(settled, { properties: { messageId: 'message-2' } }));

      expect(logs.withMessage('Bet settlement processed').map((r) => r.correlationId)).toEqual([
        'chain-1',
        'message-2',
      ]);
    });

    it('ACKs a duplicate without counting it as processed', async () => {
      settledHandler.handle.mockResolvedValue({ outcome: 'duplicate' });

      const controls = await deliver(QUEUES.settled, message(settled));

      expectOnly(controls, 'ack');
      expect(await metric('bet_events_duplicate_total', { event_type: 'bet.settled' })).toBe(1);
      expect(await metric('bet_events_processed_total', { event_type: 'bet.settled' })).toBe(0);
      expect(logs.withMessage('Duplicate event ignored')).toHaveLength(1);
    });
  });

  describe('invalid messages go to the DLQ without retries', () => {
    it.each([
      ['not JSON', { raw: '{"eventId":' }, ErrorCode.MALFORMED_MESSAGE],
      ['a JSON array', { raw: '[]' }, ErrorCode.MALFORMED_MESSAGE],
      ['JSON null', { raw: 'null' }, ErrorCode.MALFORMED_MESSAGE],
      ['a JSON string', { raw: '"bet.settled"' }, ErrorCode.MALFORMED_MESSAGE],
      ['another event type', { raw: JSON.stringify(rollback) }, ErrorCode.EVENT_TYPE_MISMATCH],
      [
        'an invalid amount',
        { raw: JSON.stringify({ ...settled, winAmount: '-5' }) },
        ErrorCode.VALIDATION_FAILED,
      ],
      [
        'an unknown currency',
        { raw: JSON.stringify({ ...settled, currency: 'GBP' }) },
        ErrorCode.UNSUPPORTED_CURRENCY,
      ],
    ])('rejects %s as %s', async (_case, options, errorCode) => {
      const controls = await deliver(QUEUES.settled, message(undefined, options));

      expectOnly(controls, 'reject');
      expect(settledHandler.handle).not.toHaveBeenCalled();
      expect(rabbitmq.publishRetry).not.toHaveBeenCalled();
      expect(
        await metric('bet_events_failed_total', {
          event_type: 'bet.settled',
          error_code: errorCode,
        }),
      ).toBe(1);
      expect(
        await metric('bet_event_dlq_total', { event_type: 'bet.settled', error_code: errorCode }),
      ).toBe(1);
      expect(logs.withMessage('Failed to process bet event')).toEqual([
        expect.objectContaining({
          level: 'error',
          errorCode,
          action: 'dead_letter',
          reason: 'permanent',
        }),
      ]);
    });

    it('logs the identifiers of a rejected event when they are valid UUIDs', async () => {
      await deliver(QUEUES.settled, message({ ...settled, currency: 'GBP' }));
      await deliver(
        QUEUES.settled,
        message({ ...settled, eventId: 'DROP TABLE bets', winAmount: 'x', playerId: 42 }),
      );

      const [unsupported, invalid] = logs.withMessage('Failed to process bet event');
      expect(unsupported).toMatchObject({
        errorCode: ErrorCode.UNSUPPORTED_CURRENCY,
        eventId: settled.eventId,
        betId: settled.betId,
        playerId: settled.playerId,
        correlationId: settled.eventId,
      });
      expect(invalid).toMatchObject({
        errorCode: ErrorCode.VALIDATION_FAILED,
        betId: settled.betId,
      });
      expect(invalid).not.toHaveProperty('eventId');
      expect(invalid).not.toHaveProperty('playerId');
      expect(logs.raw.join('\n')).not.toContain('DROP TABLE');
    });

    it('logs which rules failed, not the values', async () => {
      await deliver(QUEUES.settled, message({ ...settled, winAmount: 'SECRET-VALUE', stake: '0' }));

      const [record] = logs.withMessage('Failed to process bet event');
      expect(record?.violations).toEqual([
        'stake:isPositiveMoneyAmount',
        'winAmount:isMoneyAmount',
      ]);
      expect(logs.raw.join('\n')).not.toContain('SECRET-VALUE');
    });

    it('rejects a business conflict and logs it as a warning', async () => {
      settledHandler.handle.mockRejectedValue(
        new BusinessConflictError(ErrorCode.INVALID_STATE_TRANSITION, 'Transition not allowed', {
          betId: settled.betId,
          betStatus: 'SETTLED',
          eventType: 'bet.settled',
        }),
      );

      const controls = await deliver(QUEUES.settled, message(settled));

      expectOnly(controls, 'reject');
      expect(logs.withMessage('Bet state conflict, event sent to DLQ')).toEqual([
        expect.objectContaining({
          level: 'warn',
          errorCode: ErrorCode.INVALID_STATE_TRANSITION,
          action: 'dead_letter',
          reason: 'conflict',
          betStatus: 'SETTLED',
          betId: settled.betId,
          eventType: 'bet.settled',
        }),
      ]);
    });
  });

  describe('temporary errors are retried a limited number of times', () => {
    it('schedules an unknown bet rollback for retry and ACKs the original', async () => {
      rollbackHandler.handle.mockRejectedValue(new BetNotFoundError(rollback.betId));
      const msg = message(rollback);

      const controls = await deliver(QUEUES.rollback, msg);

      expect(rabbitmq.publishRetry).toHaveBeenCalledWith(msg, {
        attempt: 1,
        delayMs: 500,
        errorCode: ErrorCode.BET_NOT_FOUND,
      });
      expectOnly(controls, 'ack');
      expect(
        await metric('bet_event_retry_total', {
          event_type: 'bet.rollback',
          error_code: ErrorCode.BET_NOT_FOUND,
        }),
      ).toBe(1);
      expect(logs.withMessage('Bet event scheduled for retry')).toEqual([
        expect.objectContaining({
          level: 'warn',
          errorCode: ErrorCode.BET_NOT_FOUND,
          nextRetryAttempt: 1,
          retryDelayMs: 500,
        }),
      ]);
    });

    it.each([
      [2, 3],
      ['2', 3],
      ['not-a-number', 1],
      [-1, 1],
    ])('reads retry attempt header %j and schedules attempt %i', async (header, next) => {
      rollbackHandler.handle.mockRejectedValue(new BetNotFoundError(rollback.betId));

      await deliver(
        QUEUES.rollback,
        message(rollback, { headers: { [HEADERS.retryAttempt]: header } }),
      );

      expect(rabbitmq.publishRetry).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ attempt: next }),
      );
    });

    it('sends the message to the DLQ when retries are exhausted', async () => {
      rollbackHandler.handle.mockRejectedValue(new BetNotFoundError(rollback.betId));

      const controls = await deliver(
        QUEUES.rollback,
        message(rollback, { headers: { [HEADERS.retryAttempt]: 3 } }),
      );

      expectOnly(controls, 'reject');
      expect(rabbitmq.publishRetry).not.toHaveBeenCalled();
      expect(
        await metric('bet_event_dlq_total', {
          event_type: 'bet.rollback',
          error_code: ErrorCode.BET_NOT_FOUND,
        }),
      ).toBe(1);
      expect(logs.withMessage('Failed to process bet event')).toEqual([
        expect.objectContaining({ reason: 'retries_exhausted', retryAttempt: 3 }),
      ]);
    });

    it.each([
      [
        'database unavailable',
        () => new Prisma.PrismaClientInitializationError("Can't reach database server", '7.10.1'),
        ErrorCode.DATABASE_UNAVAILABLE,
      ],
      [
        'repeated deadlocks',
        () => Object.assign(new Error('deadlock detected'), { code: '40P01' }),
        ErrorCode.DATABASE_TRANSACTION_FAILED,
      ],
      ['an unexpected error', () => new TypeError('boom'), ErrorCode.UNEXPECTED_ERROR],
    ])('retries on %s', async (_case, error, errorCode) => {
      settledHandler.handle.mockRejectedValue(error());

      const controls = await deliver(QUEUES.settled, message(settled));

      expectOnly(controls, 'ack');
      expect(rabbitmq.publishRetry).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ errorCode }),
      );
      expect(logs.withMessage('Failed to process bet event')).toEqual([
        expect.objectContaining({ level: 'error', errorCode, action: 'retry' }),
      ]);
    });

    it('sends a database constraint violation straight to the DLQ', async () => {
      settledHandler.handle.mockRejectedValue(
        Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
        }),
      );

      const controls = await deliver(QUEUES.settled, message(settled));

      expectOnly(controls, 'reject');
      expect(logs.withMessage('Failed to process bet event')).toEqual([
        expect.objectContaining({
          errorCode: ErrorCode.DATABASE_CONSTRAINT_VIOLATION,
          reason: 'permanent',
        }),
      ]);
    });

    it('returns the message to the queue if the retry copy could not be published', async () => {
      settledHandler.handle.mockRejectedValue(new TypeError('boom'));
      rabbitmq.publishRetry.mockRejectedValue(new Error('channel closed'));

      const controls = await deliver(QUEUES.settled, message(settled));

      expectOnly(controls, 'requeue');
      expect(
        await metric('bet_event_processing_duration_seconds_count', {
          event_type: 'bet.settled',
          outcome: 'requeued',
        }),
      ).toBe(1);
      expect(
        logs.withMessage('Failed to schedule retry, returning message to the queue'),
      ).toHaveLength(1);
    });
  });

  it('does not write credentials from error messages to the log', async () => {
    settledHandler.handle.mockRejectedValue(
      new Error('connect ECONNREFUSED postgresql://admin:pa55word@db:5432/bets'),
    );

    await deliver(QUEUES.settled, message(settled));

    const output = logs.raw.join('\n');
    expect(output).toContain('postgresql://[REDACTED]@db:5432/bets');
    expect(output).not.toContain('pa55word');
  });
});
