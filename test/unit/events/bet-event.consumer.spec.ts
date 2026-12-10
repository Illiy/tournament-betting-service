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
import { ConsumptionGuard } from '../../../src/modules/events/consumption-guard.service';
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

/** Исходный формат задания (§5.1): без eventId, eventType, eventVersion и occurredAt. */
const originalSettled = {
  betId: settled.betId,
  playerId: settled.playerId,
  currency: settled.currency,
  stake: settled.stake,
  winAmount: settled.winAmount,
  settledAt: settled.settledAt,
};
const MESSAGE_ID = '3f2b8c1e-5a6d-4e7f-8a9b-0c1d2e3f4a5b';
/** 2026-12-10T10:00:01Z в секундах Unix: AMQP timestamp. */
const AMQP_TIMESTAMP = 1_796_896_801;

interface MessageOptions {
  headers?: Record<string, unknown>;
  properties?: Record<string, unknown>;
  fields?: Record<string, unknown>;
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
      ...options.fields,
    },
    properties: { headers: options.headers ?? {}, ...options.properties },
  } as unknown as ConsumeMessage;
}

/**
 * Заголовки копии, вернувшейся из retry-очереди: номер попытки и запись брокера x-death
 * о том, что сообщение истекло в этой очереди.
 */
function retried(attempt: unknown, retryQueue: string): Record<string, unknown> {
  return {
    [HEADERS.retryAttempt]: attempt,
    'x-death': [{ queue: retryQueue, reason: 'expired', count: 1, exchange: 'bet.events.retry' }],
  };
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
  let guard: { pauseUntilDatabaseAvailable: jest.Mock; pauseUntilPublisherRecovers: jest.Mock };

  beforeEach(async () => {
    logs.clear();
    rabbitmq = {
      consume: jest.fn<Promise<void>, [string, MessageHandler]>(),
      publishRetry: jest.fn().mockResolvedValue(undefined),
    };
    guard = {
      pauseUntilDatabaseAvailable: jest.fn().mockResolvedValue(undefined),
      pauseUntilPublisherRecovers: jest.fn().mockResolvedValue(undefined),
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
        { provide: ConsumptionGuard, useValue: guard },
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
          contract: 'extended',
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

    // UUID сравниваются в PostgreSQL как текст: в верхнем регистре это был бы другой ключ.
    it('normalizes UUIDs to lowercase before the handler and the log see them', async () => {
      await deliver(
        QUEUES.settled,
        message({
          ...settled,
          eventId: settled.eventId.toUpperCase(),
          betId: settled.betId.toUpperCase(),
          playerId: settled.playerId.toUpperCase(),
        }),
      );

      expect(settledHandler.handle).toHaveBeenCalledWith(
        expect.objectContaining({
          eventId: settled.eventId,
          betId: settled.betId,
          playerId: settled.playerId,
        }),
      );
      expect(logs.withMessage('Bet settlement processed')).toEqual([
        expect.objectContaining({
          eventId: settled.eventId,
          betId: settled.betId,
          playerId: settled.playerId,
        }),
      ]);
    });
  });

  // DEC-016: формат из задания принимается наравне с расширенным.
  describe('original event format', () => {
    it('takes eventId from the AMQP messageId and the time from the AMQP timestamp', async () => {
      const controls = await deliver(
        QUEUES.settled,
        message(originalSettled, {
          properties: { messageId: MESSAGE_ID.toUpperCase(), timestamp: AMQP_TIMESTAMP },
        }),
      );

      expectOnly(controls, 'ack');
      expect(settledHandler.handle).toHaveBeenCalledWith({
        ...originalSettled,
        eventId: MESSAGE_ID,
        eventType: 'bet.settled',
        eventVersion: 1,
        occurredAt: '2026-12-10T10:00:01.000Z',
      });
      expect(logs.withMessage('Bet settlement processed')).toEqual([
        expect.objectContaining({
          contract: 'original',
          eventId: MESSAGE_ID,
          betId: settled.betId,
        }),
      ]);
    });

    it('gives a rollback the next version after settlement', async () => {
      await deliver(
        QUEUES.rollback,
        message(
          { betId: rollback.betId, playerId: rollback.playerId },
          {
            properties: { messageId: MESSAGE_ID, timestamp: AMQP_TIMESTAMP },
          },
        ),
      );

      expect(rollbackHandler.handle).toHaveBeenCalledWith({
        eventId: MESSAGE_ID,
        eventType: 'bet.rollback',
        eventVersion: 2,
        occurredAt: '2026-12-10T10:00:01.000Z',
        betId: rollback.betId,
        playerId: rollback.playerId,
      });
    });

    it('uses the receive time when the message has no AMQP timestamp', async () => {
      const before = Date.now();
      await deliver(
        QUEUES.settled,
        message(originalSettled, { properties: { messageId: MESSAGE_ID } }),
      );

      const [event] = settledHandler.handle.mock.calls[0] as [{ occurredAt: string }];
      expect(Date.parse(event.occurredAt)).toBeGreaterThanOrEqual(before - 1);
      expect(Date.parse(event.occurredAt)).toBeLessThanOrEqual(Date.now());
    });

    it.each([
      ['no messageId', {}],
      ['a messageId that is not a UUID', { messageId: 'message-1' }],
    ])('rejects an event with %s: betId cannot identify the event', async (_case, properties) => {
      const controls = await deliver(QUEUES.settled, message(originalSettled, { properties }));

      expectOnly(controls, 'reject');
      expect(settledHandler.handle).not.toHaveBeenCalled();
      expect(logs.withMessage('Failed to process bet event')).toEqual([
        expect.objectContaining({
          errorCode: ErrorCode.VALIDATION_FAILED,
          errorMessage: 'Event without eventId must have a UUID messageId in the AMQP properties',
          violations: ['messageId:isUuid'],
          contract: 'original',
          betId: settled.betId,
        }),
      ]);
    });

    it('validates the payload of the original format like the extended one', async () => {
      await deliver(
        QUEUES.settled,
        message({ ...originalSettled, winAmount: '-1' }, { properties: { messageId: MESSAGE_ID } }),
      );

      expect(logs.withMessage('Failed to process bet event')).toEqual([
        expect.objectContaining({
          errorCode: ErrorCode.VALIDATION_FAILED,
          violations: ['winAmount:isMoneyAmount'],
        }),
      ]);
    });

    // Хотя бы одно поле расширения — это расширенный формат, и тогда нужны все четыре.
    it('does not fill in a partial envelope of the extended format', async () => {
      await deliver(
        QUEUES.settled,
        message(
          { ...originalSettled, eventId: settled.eventId },
          { properties: { messageId: MESSAGE_ID } },
        ),
      );

      expect(settledHandler.handle).not.toHaveBeenCalled();
      expect(logs.withMessage('Failed to process bet event')).toEqual([
        expect.objectContaining({
          errorCode: ErrorCode.VALIDATION_FAILED,
          contract: 'extended',
          violations: expect.arrayContaining([
            'eventType:equals',
            'eventVersion:isInt',
            'occurredAt:isIsoTimestamp',
          ]),
        }),
      ]);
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

    it.each([
      [
        'an event that occurred in the future',
        () => ({ ...settled, occurredAt: new Date(Date.now() + 10 * 60_000).toISOString() }),
        ['occurredAt:notInFuture'],
      ],
      [
        'a bet settled after the event was published',
        () => ({ ...settled, settledAt: '2026-12-10T10:10:01.000Z' }),
        ['settledAt:notAfterOccurredAt'],
      ],
    ])('rejects %s as a validation failure', async (_case, payload, violations) => {
      const controls = await deliver(QUEUES.settled, message(payload()));

      expectOnly(controls, 'reject');
      expect(settledHandler.handle).not.toHaveBeenCalled();
      expect(logs.withMessage('Failed to process bet event')).toEqual([
        expect.objectContaining({
          errorCode: ErrorCode.VALIDATION_FAILED,
          reason: 'permanent',
          violations,
        }),
      ]);
    });

    it('accepts small clock differences between the source and the service', async () => {
      const soon = new Date(Date.now() + 60_000).toISOString();
      const controls = await deliver(
        QUEUES.settled,
        message({ ...settled, occurredAt: soon, settledAt: soon }),
      );
      await deliver(QUEUES.settled, message({ ...settled, settledAt: '2026-12-10T10:04:00.000Z' }));

      expectOnly(controls, 'ack');
      expect(settledHandler.handle).toHaveBeenCalledTimes(2);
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
        routingKey: 'bet.rollback',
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
        message(rollback, { headers: retried(header, QUEUES.rollbackRetry) }),
      );

      expect(rabbitmq.publishRetry).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ attempt: next }),
      );
    });

    it.each([
      ['without x-death', { [HEADERS.retryAttempt]: 3 }],
      ['with x-death of another queue', retried(3, QUEUES.settledRetry)],
      [
        'rejected rather than expired in the retry queue',
        {
          [HEADERS.retryAttempt]: 3,
          'x-death': [{ queue: QUEUES.rollbackRetry, reason: 'rejected', count: 1 }],
        },
      ],
    ])('ignores x-retry-attempt set by the producer (%s)', async (_case, headers) => {
      rollbackHandler.handle.mockRejectedValue(new BetNotFoundError(rollback.betId));

      const controls = await deliver(QUEUES.rollback, message(rollback, { headers }));

      // Первая временная ошибка — первая попытка, а не DLQ.
      expectOnly(controls, 'ack');
      expect(rabbitmq.publishRetry).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ attempt: 1 }),
      );
      expect(
        logs.withMessage(
          'Ignored x-retry-attempt of a message that did not come from the retry queue',
        ),
      ).toEqual([
        expect.objectContaining({ level: 'warn', retryAttemptHeader: 3, retryAttempt: 0 }),
      ]);
    });

    it('sends the message to the DLQ when retries are exhausted', async () => {
      rollbackHandler.handle.mockRejectedValue(new BetNotFoundError(rollback.betId));

      const controls = await deliver(
        QUEUES.rollback,
        message(rollback, { headers: retried(3, QUEUES.rollbackRetry) }),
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

    // DEC-038: копия для retry уходит по routing key своего типа, а не по ключу доставки.
    it('publishes the retry copy with the routing key of the event type', async () => {
      settledHandler.handle.mockRejectedValue(new TypeError('boom'));

      await deliver(
        QUEUES.settled,
        message(settled, { fields: { exchange: '', routingKey: QUEUES.settled } }),
      );

      expect(rabbitmq.publishRetry).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ routingKey: 'bet.settled' }),
      );
    });

    it.each([
      [
        'a lock timeout',
        () =>
          new Prisma.PrismaClientKnownRequestError('Raw query failed', {
            code: 'P2010',
            clientVersion: '7.10.1',
            meta: {
              driverAdapterError: {
                name: 'DriverAdapterError',
                cause: { originalCode: '55P03', kind: 'postgres', code: '55P03' },
              },
            },
          }),
        ErrorCode.DATABASE_TIMEOUT,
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

    it('pauses consumers and returns the message if the retry copy could not be published', async () => {
      settledHandler.handle.mockRejectedValue(new TypeError('boom'));
      rabbitmq.publishRetry.mockRejectedValue(new Error('channel closed'));

      const controls = await deliver(QUEUES.settled, message(settled));

      expectOnly(controls, 'requeue');
      expect(guard.pauseUntilPublisherRecovers).toHaveBeenCalledTimes(1);
      expect(guard.pauseUntilPublisherRecovers.mock.invocationCallOrder[0]).toBeLessThan(
        controls.requeue.mock.invocationCallOrder[0] ?? 0,
      );
      expect(
        await metric('bet_event_processing_duration_seconds_count', {
          event_type: 'bet.settled',
          outcome: 'requeued',
        }),
      ).toBe(1);
      expect(logs.withMessage('Failed to schedule retry, event returned to the queue')).toEqual([
        expect.objectContaining({
          level: 'error',
          action: 'requeue',
          errorMessage: 'channel closed',
        }),
      ]);
    });
  });

  // DEC-037: недоступная база — не свойство события, попытка не расходуется.
  describe('database unavailable', () => {
    it.each([
      [
        'a client that cannot connect',
        () => new Prisma.PrismaClientInitializationError("Can't reach database server", '7.10.1'),
      ],
      ['an exhausted pool', () => new Error('timeout exceeded when trying to connect')],
      [
        'a refused connection',
        () =>
          Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED' }),
      ],
    ])('pauses consumers and returns the message on %s', async (_case, error) => {
      settledHandler.handle.mockRejectedValue(error());

      const controls = await deliver(
        QUEUES.settled,
        message(settled, { headers: retried(3, QUEUES.settledRetry) }),
      );

      expectOnly(controls, 'requeue');
      expect(guard.pauseUntilDatabaseAvailable).toHaveBeenCalledTimes(1);
      expect(guard.pauseUntilDatabaseAvailable.mock.invocationCallOrder[0]).toBeLessThan(
        controls.requeue.mock.invocationCallOrder[0] ?? 0,
      );
      // Последняя попытка не ушла в DLQ: недоступность базы попыток не тратит.
      expect(rabbitmq.publishRetry).not.toHaveBeenCalled();
      expect(
        await metric('bet_event_dlq_total', {
          event_type: 'bet.settled',
          error_code: ErrorCode.DATABASE_UNAVAILABLE,
        }),
      ).toBe(0);
      expect(
        await metric('bet_events_failed_total', {
          event_type: 'bet.settled',
          error_code: ErrorCode.DATABASE_UNAVAILABLE,
        }),
      ).toBe(1);
      expect(logs.withMessage('Database unavailable, event returned to the queue')).toEqual([
        expect.objectContaining({
          level: 'warn',
          errorCode: ErrorCode.DATABASE_UNAVAILABLE,
          action: 'requeue',
          retryAttempt: 3,
        }),
      ]);
    });

    it('sends the message to the DLQ if handling the failure itself fails', async () => {
      settledHandler.handle.mockRejectedValue(
        new Prisma.PrismaClientInitializationError("Can't reach database server", '7.10.1'),
      );
      guard.pauseUntilDatabaseAvailable.mockRejectedValue(new Error('pause failed'));

      const controls = await deliver(QUEUES.settled, message(settled));

      expectOnly(controls, 'reject');
      expect(
        await metric('bet_event_dlq_total', {
          event_type: 'bet.settled',
          error_code: ErrorCode.UNEXPECTED_ERROR,
        }),
      ).toBe(1);
      expect(logs.withMessage('Failed to handle a bet event failure, event sent to DLQ')).toEqual([
        expect.objectContaining({ level: 'error', errorMessage: 'pause failed' }),
      ]);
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
