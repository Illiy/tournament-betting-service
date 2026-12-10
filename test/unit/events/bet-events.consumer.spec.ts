import { Test, type TestingModule } from '@nestjs/testing';
import type { ConsumeMessage } from 'amqplib';

import { ErrorCode } from '../../../apps/api/src/common/exceptions/error-codes';
import {
  BetNotFoundError,
  BetVersionGapError,
  BusinessConflictError,
  EventIdConflictError,
  PlayerNotFoundError,
  UnsupportedCurrencyError,
} from '../../../apps/api/src/common/exceptions/event-processing.exceptions';
import { Prisma } from '../../../apps/api/src/infrastructure/database/generated/prisma/client';
import { LoggerModule } from '../../../apps/api/src/infrastructure/logger/logger.module';
import { MetricsService } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import {
  BET_EVENTS_QUEUE,
  HEADERS,
  retryQueueName,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import {
  type MessageControls,
  type MessageHandler,
  RabbitMQService,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import {
  BetEventsConsumer,
  deliveryOf,
} from '../../../apps/api/src/modules/events/consumers/bet-events.consumer';
import { ConsumptionGuard } from '../../../apps/api/src/modules/events/consumption-guard.service';
import { BetRollbackEventDto } from '../../../apps/api/src/modules/events/dto/bet-rollback-event.dto';
import { BetSettledEventDto } from '../../../apps/api/src/modules/events/dto/bet-settled-event.dto';
import { EventDiagnosticsRepository } from '../../../apps/api/src/modules/events/event-diagnostics.repository';
import { BetRollbackHandler } from '../../../apps/api/src/modules/events/handlers/bet-rollback.handler';
import { BetSettledHandler } from '../../../apps/api/src/modules/events/handlers/bet-settled.handler';
import { RateSnapshotNotFoundError } from '../../../apps/api/src/modules/scoring/rate-snapshot.errors';
import { capturedLogs, logCaptureModule } from '../../support/log-capture';
import { metricValue } from '../../support/metrics';
import { unitConfigModule } from '../../support/unit';

const settled = {
  eventId: 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e',
  eventType: 'bet.settled',
  schemaVersion: 1,
  betVersion: 1,
  occurredAt: '2026-12-10T10:00:01.000Z',
  betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
  playerId: '550e8400-e29b-41d4-a716-446655440000',
  currency: 'EUR',
  stake: '50.00',
  // Чистый выигрыш: общая выплата 120.50 минус ставка 50.00.
  winAmount: '70.50',
  settledAt: '2026-12-10T10:00:00.000Z',
};

const rollback = {
  eventId: '9c31b7e3-56d0-4db6-9a20-6a8bdb9a0021',
  eventType: 'bet.rollback',
  schemaVersion: 1,
  betVersion: 2,
  occurredAt: '2026-12-10T10:05:00.000Z',
  betId: settled.betId,
  playerId: settled.playerId,
};

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

/** Исходный формат задания (§5.1): без eventId, eventType, schemaVersion, betVersion и occurredAt. */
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

/** Задержки retry unit-окружения: RABBITMQ_RETRY_DELAYS_MS=300,600,900. */
const DELAYS = [300, 600, 900] as const;
const FIRST_RETRY_QUEUE = retryQueueName(DELAYS[0]);

interface MessageOptions {
  headers?: Record<string, unknown>;
  properties?: Record<string, unknown>;
  fields?: Record<string, unknown>;
  raw?: string;
}

function message(payload: unknown, options: MessageOptions = {}): ConsumeMessage {
  const eventType =
    typeof payload === 'object' && payload !== null
      ? (payload as { eventType?: unknown }).eventType
      : undefined;
  return {
    content: Buffer.from(options.raw ?? JSON.stringify(payload), 'utf8'),
    fields: {
      deliveryTag: 1,
      redelivered: false,
      exchange: 'bet.events',
      routingKey: typeof eventType === 'string' ? eventType : 'bet.settled',
      consumerTag: 'unit-test',
      ...options.fields,
    },
    properties: { headers: options.headers ?? {}, ...options.properties },
  } as unknown as ConsumeMessage;
}

/**
 * Копия, вернувшаяся из retry-очереди: брокер доставляет её с ключом `retry.<метка>`, тип —
 * в x-original-routing-key, x-death подтверждает истечение TTL в нашей retry-очереди.
 */
function retried(
  payload: unknown,
  attempt: unknown,
  eventRoutingKey: string,
  retryQueue = retryQueueName(DELAYS[0]),
): ConsumeMessage {
  return message(payload, {
    fields: { routingKey: 'retry.300ms' },
    headers: {
      [HEADERS.retryAttempt]: attempt,
      [HEADERS.originalRoutingKey]: eventRoutingKey,
      [HEADERS.cc]: [eventRoutingKey],
      'x-death': [{ queue: retryQueue, reason: 'expired', count: 1, exchange: 'bet.retry' }],
    },
  });
}

type Controls = { [K in keyof MessageControls]: jest.Mock };

/**
 * Решения единственного consumer'а bet.events.queue (§8.3, §8.4, §29.1): ACK после COMMIT и
 * для дубликата, ограниченный retry с задержками из конфигурации для временных ошибок,
 * явная публикация в DLQ типа события для постоянных ошибок и конфликтов.
 */
describe('BetEventsConsumer', () => {
  let moduleRef: TestingModule;
  const logs = capturedLogs;
  let metrics: MetricsService;
  let rabbitmq: {
    consume: jest.Mock<Promise<void>, [string, MessageHandler]>;
    publishRetry: jest.Mock;
    publishDeadLetter: jest.Mock;
  };
  let settledHandler: { handle: jest.Mock };
  let rollbackHandler: { handle: jest.Mock };
  let guard: { pauseUntilDatabaseAvailable: jest.Mock; pauseUntilPublisherRecovers: jest.Mock };
  let diagnostics: { record: jest.Mock };

  beforeEach(async () => {
    logs.clear();
    rabbitmq = {
      consume: jest.fn<Promise<void>, [string, MessageHandler]>(),
      publishRetry: jest.fn().mockResolvedValue(undefined),
      publishDeadLetter: jest.fn().mockResolvedValue(undefined),
    };
    guard = {
      pauseUntilDatabaseAvailable: jest.fn().mockResolvedValue(undefined),
      pauseUntilPublisherRecovers: jest.fn().mockResolvedValue(undefined),
    };
    settledHandler = { handle: jest.fn().mockResolvedValue({ outcome: 'processed' }) };
    rollbackHandler = { handle: jest.fn().mockResolvedValue({ outcome: 'processed' }) };
    diagnostics = { record: jest.fn() };

    moduleRef = await Test.createTestingModule({
      imports: [unitConfigModule(), logCaptureModule(logs), LoggerModule.forRoot()],
      providers: [
        BetEventsConsumer,
        MetricsService,
        { provide: RabbitMQService, useValue: rabbitmq },
        { provide: ConsumptionGuard, useValue: guard },
        { provide: BetSettledHandler, useValue: settledHandler },
        { provide: BetRollbackHandler, useValue: rollbackHandler },
        { provide: EventDiagnosticsRepository, useValue: diagnostics },
      ],
    }).compile();
    await moduleRef.init();
    metrics = moduleRef.get(MetricsService);
  });

  afterEach(async () => {
    await moduleRef.close();
  });

  async function deliver(msg: ConsumeMessage): Promise<Controls> {
    const registration = rabbitmq.consume.mock.calls[0];
    if (!registration) {
      throw new Error('No consumer registered');
    }
    const controls: Controls = { ack: jest.fn(), reject: jest.fn(), requeue: jest.fn() };
    await registration[1](msg, controls);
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

  /** Сообщение ушло в DLQ явной публикацией (с подтверждением) и подтверждено ACK. */
  function expectDeadLettered(
    controls: Controls,
    letter: Record<string, unknown>,
  ): Record<string, unknown> {
    expectOnly(controls, 'ack');
    expect(rabbitmq.publishRetry).not.toHaveBeenCalled();
    expect(rabbitmq.publishDeadLetter).toHaveBeenCalledTimes(1);
    const [, published] = rabbitmq.publishDeadLetter.mock.calls[0] as [unknown, object];
    expect(published).toMatchObject(letter);
    // ACK — только после подтверждения копии в DLQ.
    expect(rabbitmq.publishDeadLetter.mock.invocationCallOrder[0]).toBeLessThan(
      controls.ack.mock.invocationCallOrder[0] ?? 0,
    );
    return published as Record<string, unknown>;
  }

  function lastDiagnostic(): Record<string, unknown> {
    const calls = diagnostics.record.mock.calls;
    return (calls[calls.length - 1]?.[0] ?? {}) as Record<string, unknown>;
  }

  it('subscribes only to bet.events.queue on startup', () => {
    expect(rabbitmq.consume.mock.calls.map(([queue]) => queue)).toEqual([BET_EVENTS_QUEUE]);
  });

  describe('success', () => {
    it('dispatches each event type to its handler and ACKs after it returns', async () => {
      const settledControls = await deliver(message(settled));
      const rollbackControls = await deliver(message(rollback));

      expectOnly(settledControls, 'ack');
      expectOnly(rollbackControls, 'ack');
      expect(settledHandler.handle).toHaveBeenCalledTimes(1);
      expect(rollbackHandler.handle).toHaveBeenCalledTimes(1);
      const [settledEvent] = settledHandler.handle.mock.calls[0] as [unknown];
      const [rollbackEvent] = rollbackHandler.handle.mock.calls[0] as [unknown];
      expect(settledEvent).toBeInstanceOf(BetSettledEventDto);
      expect(settledEvent).toEqual(settled);
      expect(rollbackEvent).toBeInstanceOf(BetRollbackEventDto);
      expect(rollbackEvent).toEqual(rollback);
    });

    it('ACKs only after the handler has finished (after COMMIT)', async () => {
      let finish: () => void = () => undefined;
      settledHandler.handle.mockReturnValue(
        new Promise((resolve) => {
          finish = () => resolve({ outcome: 'processed' });
        }),
      );
      const controls: Controls = { ack: jest.fn(), reject: jest.fn(), requeue: jest.fn() };
      const handling = rabbitmq.consume.mock.calls[0]![1](message(settled), controls);
      await new Promise((resolve) => setImmediate(resolve));

      expect(controls.ack).not.toHaveBeenCalled();
      finish();
      await handling;
      expectOnly(controls, 'ack');
    });

    it('counts, logs and records the processed event with its context', async () => {
      await deliver(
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
          routingKey: 'bet.settled',
          eventId: settled.eventId,
          betId: settled.betId,
          playerId: settled.playerId,
          betVersion: 1,
          schemaVersion: 1,
          // Продюсер не передал correlationId: цепочку связывает eventId.
          correlationId: settled.eventId,
          contract: 'extended',
          traceId: TRACE_ID,
          retryAttempt: 0,
          redelivered: false,
          durationMs: expect.any(Number),
        }),
      ]);
      expect(diagnostics.record).toHaveBeenCalledWith({
        stage: 'PROCESSING_SUCCEEDED',
        eventId: settled.eventId,
        eventType: 'bet.settled',
        betId: settled.betId,
        playerId: settled.playerId,
        correlationId: settled.eventId,
        routingKey: 'bet.settled',
        queue: BET_EVENTS_QUEUE,
        attempt: 0,
        redelivered: false,
      });
    });

    it('uses the AMQP correlationId, then messageId, as the correlation ID', async () => {
      await deliver(message(settled, { properties: { correlationId: 'chain-1' } }));
      await deliver(message(settled, { properties: { messageId: 'message-2' } }));

      expect(logs.withMessage('Bet settlement processed').map((r) => r.correlationId)).toEqual([
        'chain-1',
        'message-2',
      ]);
    });

    it('ACKs a duplicate without counting it as processed', async () => {
      settledHandler.handle.mockResolvedValue({ outcome: 'duplicate' });

      const controls = await deliver(message(settled));

      expectOnly(controls, 'ack');
      expect(await metric('bet_events_duplicate_total', { event_type: 'bet.settled' })).toBe(1);
      expect(await metric('bet_events_processed_total', { event_type: 'bet.settled' })).toBe(0);
      expect(logs.withMessage('Duplicate event ignored')).toHaveLength(1);
      expect(lastDiagnostic()).toMatchObject({ stage: 'DUPLICATE', eventId: settled.eventId });
    });

    it('accepts a zero net win: the stake is not subtracted from winAmount again', async () => {
      const controls = await deliver(message({ ...settled, winAmount: '0' }));

      expectOnly(controls, 'ack');
      expect(settledHandler.handle).toHaveBeenCalledWith(
        expect.objectContaining({ stake: '50.00', winAmount: '0' }),
      );
    });

    // UUID сравниваются в PostgreSQL как текст: в верхнем регистре это был бы другой ключ.
    it('normalizes UUIDs to lowercase before the handler and the log see them', async () => {
      await deliver(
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
    });

    it('survives a failing diagnostics write', async () => {
      diagnostics.record.mockImplementation(() => {
        throw new Error('diagnostics down');
      });

      const controls = await deliver(message(settled));

      expectOnly(controls, 'ack');
      expect(logs.withMessage('Failed to record event diagnostics')).toHaveLength(1);
    });
  });

  // §29.1: тип события — по доверенному routing key; у retry-копии — x-original-routing-key.
  describe('event type from the routing key', () => {
    it('takes the type of a retry copy from x-original-routing-key', async () => {
      const controls = await deliver(retried(rollback, 1, 'bet.rollback'));

      expectOnly(controls, 'ack');
      expect(rollbackHandler.handle).toHaveBeenCalledTimes(1);
      expect(await metric('bet_events_received_total', { event_type: 'bet.rollback' })).toBe(1);
    });

    it('does not trust x-original-routing-key without x-death of our retry queue', async () => {
      const controls = await deliver(
        message(rollback, {
          fields: { routingKey: 'retry.300ms' },
          headers: { [HEADERS.originalRoutingKey]: 'bet.rollback' },
        }),
      );

      // Тип взят из тела события; метрики — с типом unknown, ключ доставки не тип события.
      expectOnly(controls, 'ack');
      expect(rollbackHandler.handle).toHaveBeenCalledTimes(1);
      expect(await metric('bet_events_received_total', { event_type: 'unknown' })).toBe(1);
    });

    it('rejects an event whose eventType differs from the routing key', async () => {
      const controls = await deliver(message(rollback, { fields: { routingKey: 'bet.settled' } }));

      expectDeadLettered(controls, {
        eventRoutingKey: 'bet.settled',
        errorCode: ErrorCode.EVENT_TYPE_MISMATCH,
        errorCategory: 'PERMANENT',
      });
      expect(rollbackHandler.handle).not.toHaveBeenCalled();
    });

    it('quarantines an original-format event whose type cannot be determined', async () => {
      const controls = await deliver(
        message(originalSettled, {
          fields: { exchange: '', routingKey: BET_EVENTS_QUEUE },
          properties: { messageId: MESSAGE_ID },
          headers: { [HEADERS.betVersion]: 1 },
        }),
      );

      expectDeadLettered(controls, {
        eventRoutingKey: undefined,
        originalRoutingKey: BET_EVENTS_QUEUE,
        errorCode: ErrorCode.VALIDATION_FAILED,
      });
      expect(logs.withMessage('Failed to process bet event, event sent to DLQ')).toEqual([
        expect.objectContaining({ violations: ['routingKey:isBetEventType'] }),
      ]);
    });
  });

  // §27.1: формат из задания принимается наравне с расширенным.
  describe('original event format', () => {
    it('takes eventId from messageId, betVersion from x-bet-version and the time from the timestamp', async () => {
      const controls = await deliver(
        message(originalSettled, {
          properties: { messageId: MESSAGE_ID.toUpperCase(), timestamp: AMQP_TIMESTAMP },
          headers: { [HEADERS.betVersion]: 1 },
        }),
      );

      expectOnly(controls, 'ack');
      expect(settledHandler.handle).toHaveBeenCalledWith({
        ...originalSettled,
        eventId: MESSAGE_ID,
        eventType: 'bet.settled',
        schemaVersion: null,
        betVersion: 1,
        occurredAt: '2026-12-10T10:00:01.000Z',
      });
      expect(logs.withMessage('Bet settlement processed')).toEqual([
        expect.objectContaining({ contract: 'original', eventId: MESSAGE_ID }),
      ]);
    });

    it('accepts x-bet-version as a digit string', async () => {
      await deliver(
        message(
          { betId: rollback.betId, playerId: rollback.playerId },
          {
            fields: { routingKey: 'bet.rollback' },
            properties: { messageId: MESSAGE_ID, timestamp: AMQP_TIMESTAMP },
            headers: { [HEADERS.betVersion]: '2' },
          },
        ),
      );

      expect(rollbackHandler.handle).toHaveBeenCalledWith({
        eventId: MESSAGE_ID,
        eventType: 'bet.rollback',
        schemaVersion: null,
        betVersion: 2,
        occurredAt: '2026-12-10T10:00:01.000Z',
        betId: rollback.betId,
        playerId: rollback.playerId,
      });
    });

    it.each([
      [
        'no messageId and no x-bet-version',
        {},
        {},
        ['messageId:isUuid', 'x-bet-version:isPositiveInteger'],
      ],
      [
        'a messageId that is not a UUID',
        { messageId: 'message-1' },
        { [HEADERS.betVersion]: 1 },
        ['messageId:isUuid'],
      ],
      [
        'x-bet-version 0',
        { messageId: MESSAGE_ID },
        { [HEADERS.betVersion]: 0 },
        ['x-bet-version:isPositiveInteger'],
      ],
      [
        'a fractional x-bet-version',
        { messageId: MESSAGE_ID },
        { [HEADERS.betVersion]: 1.5 },
        ['x-bet-version:isPositiveInteger'],
      ],
    ])('rejects an event with %s', async (_case, properties, headers, violations) => {
      const controls = await deliver(message(originalSettled, { properties, headers }));

      expectDeadLettered(controls, { errorCode: ErrorCode.VALIDATION_FAILED });
      expect(settledHandler.handle).not.toHaveBeenCalled();
      expect(logs.withMessage('Failed to process bet event, event sent to DLQ')).toEqual([
        expect.objectContaining({ violations, contract: 'original' }),
      ]);
    });

    it('ignores x-bet-version of an extended event: betVersion comes from the payload', async () => {
      await deliver(message(settled, { headers: { [HEADERS.betVersion]: 7 } }));

      expect(settledHandler.handle).toHaveBeenCalledWith(
        expect.objectContaining({ betVersion: 1 }),
      );
    });
  });

  describe('poison messages go straight to the DLQ', () => {
    it.each([
      ['not JSON', { raw: '{"eventId":' }, ErrorCode.MALFORMED_MESSAGE],
      ['a JSON array', { raw: '[]' }, ErrorCode.MALFORMED_MESSAGE],
      ['JSON null', { raw: 'null' }, ErrorCode.MALFORMED_MESSAGE],
      [
        'an unsupported schemaVersion',
        { raw: JSON.stringify({ ...settled, schemaVersion: 2 }) },
        ErrorCode.UNSUPPORTED_SCHEMA_VERSION,
      ],
      [
        'more fraction digits than the currency allows',
        { raw: JSON.stringify({ ...settled, winAmount: '70.505' }) },
        ErrorCode.DECIMAL_SCALE_EXCEEDED,
      ],
      [
        'a negative net win',
        { raw: JSON.stringify({ ...settled, winAmount: '-5' }) },
        ErrorCode.VALIDATION_FAILED,
      ],
    ])('dead-letters %s as %s', async (_case, options, errorCode) => {
      const controls = await deliver(message(undefined, options));

      expectDeadLettered(controls, {
        eventRoutingKey: 'bet.settled',
        originalRoutingKey: 'bet.settled',
        errorCode,
        errorCategory: 'PERMANENT',
        attempt: 0,
      });
      expect(settledHandler.handle).not.toHaveBeenCalled();
      expect(
        await metric('bet_event_dlq_total', { event_type: 'bet.settled', error_code: errorCode }),
      ).toBe(1);
      expect(logs.withMessage('Failed to process bet event, event sent to DLQ')).toEqual([
        expect.objectContaining({ level: 'error', errorCode, reason: 'permanent' }),
      ]);
      expect(lastDiagnostic()).toMatchObject({ stage: 'DEAD_LETTERED', errorCode });
    });

    it.each([
      ['a JSON number stake', { stake: 50 }, ['stake:isDecimalString']],
      ['a zero stake', { stake: '0.00' }, ['stake:isPositiveDecimal']],
      ['an exponent', { winAmount: '1e2' }, ['winAmount:isDecimalString']],
      ['leading zeros', { winAmount: '007.50' }, ['winAmount:isDecimalString']],
      ['an amount out of NUMERIC(20,8)', { stake: '1000000000000' }, ['stake:fitsNumeric20_8']],
      ['betVersion 0', { betVersion: 0 }, ['betVersion:min']],
    ])('rejects %s by rule, without the value in the log', async (_case, patch, violations) => {
      await deliver(message({ ...settled, ...patch }));

      expect(logs.withMessage('Failed to process bet event, event sent to DLQ')).toEqual([
        expect.objectContaining({ errorCode: ErrorCode.VALIDATION_FAILED, violations }),
      ]);
    });

    it('logs the identifiers of a rejected event only when they are valid UUIDs', async () => {
      await deliver(
        message({ ...settled, eventId: 'DROP TABLE bets', winAmount: 'x', playerId: 42 }),
      );

      const [invalid] = logs.withMessage('Failed to process bet event, event sent to DLQ');
      expect(invalid).toMatchObject({
        errorCode: ErrorCode.VALIDATION_FAILED,
        betId: settled.betId,
      });
      expect(invalid).not.toHaveProperty('eventId');
      expect(invalid).not.toHaveProperty('playerId');
      expect(logs.raw.join('\n')).not.toContain('DROP TABLE');
    });

    it('rejects an event that occurred in the future', async () => {
      await deliver(
        message({ ...settled, occurredAt: new Date(Date.now() + 10 * 60_000).toISOString() }),
      );

      expect(logs.withMessage('Failed to process bet event, event sent to DLQ')).toEqual([
        expect.objectContaining({ violations: ['occurredAt:notInFuture'] }),
      ]);
    });

    it.each([
      [
        'a player that is not a registered PLAYER',
        () => new PlayerNotFoundError(settled.playerId),
        ErrorCode.PLAYER_NOT_FOUND,
        'PERMANENT',
      ],
      [
        'an eventId reused with another payload',
        () => new EventIdConflictError(settled.eventId, 'bet.settled'),
        ErrorCode.EVENT_ID_CONFLICT,
        'PERMANENT',
      ],
      [
        'no currency rate snapshot at settledAt',
        () => new RateSnapshotNotFoundError('EUR', new Date(settled.settledAt)),
        ErrorCode.RATE_SNAPSHOT_NOT_FOUND,
        'PERMANENT',
      ],
      [
        'a currency without a rate in the snapshot effective at settledAt',
        () =>
          new UnsupportedCurrencyError('GBP', {
            settledAt: settled.settledAt,
            rateConfigVersion: 'c'.repeat(64),
          }),
        ErrorCode.UNSUPPORTED_CURRENCY,
        'PERMANENT',
      ],
      [
        'a database constraint violation',
        () => Object.assign(new Error('duplicate key value'), { code: '23505' }),
        ErrorCode.DATABASE_CONSTRAINT_VIOLATION,
        'PERMANENT',
      ],
    ])('dead-letters %s without retries', async (_case, error, errorCode, errorCategory) => {
      settledHandler.handle.mockRejectedValue(error());

      const controls = await deliver(message(settled));

      expectDeadLettered(controls, {
        eventRoutingKey: 'bet.settled',
        errorCode,
        errorCategory,
        eventId: settled.eventId,
        correlationId: settled.eventId,
      });
    });

    it.each([
      [ErrorCode.STALE_BET_VERSION],
      [ErrorCode.BET_VERSION_CONFLICT],
      [ErrorCode.INVALID_STATE_TRANSITION],
      [ErrorCode.PLAYER_MISMATCH],
    ] as const)('dead-letters the business conflict %s and logs it as a warning', async (code) => {
      rollbackHandler.handle.mockRejectedValue(
        new BusinessConflictError(code, 'Conflict', { betId: rollback.betId, appliedVersion: 2 }),
      );

      const controls = await deliver(message(rollback));

      expectDeadLettered(controls, {
        eventRoutingKey: 'bet.rollback',
        errorCode: code,
        errorCategory: 'BUSINESS_CONFLICT',
      });
      expect(logs.withMessage('Bet state conflict, event sent to DLQ')).toEqual([
        expect.objectContaining({
          level: 'warn',
          errorCode: code,
          errorCategory: 'BUSINESS_CONFLICT',
          reason: 'conflict',
          appliedVersion: 2,
        }),
      ]);
    });

    it('rejects the original to the queue DLX if the DLQ copy is not confirmed', async () => {
      rabbitmq.publishDeadLetter.mockRejectedValue(new Error('channel closed'));

      const controls = await deliver(message({ ...settled, winAmount: '-5' }));

      expectOnly(controls, 'reject');
      expect(
        logs.withMessage(
          'Failed to publish event to DLQ, rejected to the queue dead-letter exchange',
        ),
      ).toEqual([expect.objectContaining({ level: 'error', errorMessage: 'channel closed' })]);
      expect(logs.withMessage('Failed to process bet event, event sent to DLQ')).toEqual([
        expect.objectContaining({ deadLetteredVia: 'reject' }),
      ]);
    });
  });

  describe('temporary errors are retried with the configured delays', () => {
    it.each([
      [
        'a rollback before its settlement',
        () => new BetNotFoundError(rollback.betId),
        ErrorCode.BET_NOT_FOUND,
      ],
      [
        'a version gap',
        () => new BetVersionGapError(rollback.betId, 0, 2),
        ErrorCode.BET_VERSION_GAP,
      ],
    ])('schedules %s for retry and ACKs the original', async (_case, error, errorCode) => {
      rollbackHandler.handle.mockRejectedValue(error());
      const msg = message(rollback);

      const controls = await deliver(msg);

      expect(rabbitmq.publishRetry).toHaveBeenCalledWith(msg, {
        eventRoutingKey: 'bet.rollback',
        attempt: 1,
        delayMs: DELAYS[0],
        errorCode,
      });
      expectOnly(controls, 'ack');
      expect(rabbitmq.publishRetry.mock.invocationCallOrder[0]).toBeLessThan(
        controls.ack.mock.invocationCallOrder[0] ?? 0,
      );
      expect(
        await metric('bet_event_retry_total', {
          event_type: 'bet.rollback',
          error_code: errorCode,
        }),
      ).toBe(1);
      expect(logs.withMessage('Bet event scheduled for retry')).toEqual([
        expect.objectContaining({
          level: 'warn',
          errorCode,
          nextRetryAttempt: 1,
          maxRetryAttempts: DELAYS.length,
          retryDelayMs: DELAYS[0],
        }),
      ]);
      expect(lastDiagnostic()).toMatchObject({ stage: 'RETRY_SCHEDULED', errorCode, attempt: 1 });
    });

    it.each([
      [1, DELAYS[1], 2],
      [2, DELAYS[2], 3],
      ['1', DELAYS[1], 2],
      ['not-a-number', DELAYS[0], 1],
    ])('uses the delay of attempt header %j', async (header, delayMs, nextAttempt) => {
      rollbackHandler.handle.mockRejectedValue(new BetNotFoundError(rollback.betId));

      await deliver(retried(rollback, header, 'bet.rollback'));

      expect(rabbitmq.publishRetry).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ eventRoutingKey: 'bet.rollback', attempt: nextAttempt, delayMs }),
      );
    });

    it.each([
      ['without x-death', { [HEADERS.retryAttempt]: 3 }],
      [
        'with x-death of another queue',
        {
          [HEADERS.retryAttempt]: 3,
          'x-death': [{ queue: 'bet.retry.5s.queue', reason: 'expired', count: 1 }],
        },
      ],
      [
        'rejected rather than expired in the retry queue',
        {
          [HEADERS.retryAttempt]: 3,
          'x-death': [{ queue: FIRST_RETRY_QUEUE, reason: 'rejected', count: 1 }],
        },
      ],
    ])('ignores x-retry-attempt set by the producer (%s)', async (_case, headers) => {
      rollbackHandler.handle.mockRejectedValue(new BetNotFoundError(rollback.betId));

      const controls = await deliver(message(rollback, { headers }));

      // Первая временная ошибка — первая попытка, а не DLQ.
      expectOnly(controls, 'ack');
      expect(rabbitmq.publishRetry).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ attempt: 1 }),
      );
      expect(
        logs.withMessage(
          'Ignored x-retry-attempt of a message that did not come from a retry queue',
        ),
      ).toEqual([
        expect.objectContaining({ level: 'warn', retryAttemptHeader: 3, retryAttempt: 0 }),
      ]);
    });

    it('dead-letters the event with its last attempt when retries are exhausted', async () => {
      rollbackHandler.handle.mockRejectedValue(new BetVersionGapError(rollback.betId, 0, 2));

      const controls = await deliver(
        retried(rollback, DELAYS.length, 'bet.rollback', retryQueueName(DELAYS[2])),
      );

      expectDeadLettered(controls, {
        eventRoutingKey: 'bet.rollback',
        originalRoutingKey: 'bet.rollback',
        errorCode: ErrorCode.BET_VERSION_GAP,
        errorCategory: 'RETRYABLE',
        attempt: DELAYS.length,
      });
      expect(
        await metric('bet_event_dlq_total', {
          event_type: 'bet.rollback',
          error_code: ErrorCode.BET_VERSION_GAP,
        }),
      ).toBe(1);
      expect(logs.withMessage('Failed to process bet event, event sent to DLQ')).toEqual([
        expect.objectContaining({ reason: 'retries_exhausted', retryAttempt: DELAYS.length }),
      ]);
    });

    it('caps a trusted attempt header at the number of configured delays', async () => {
      rollbackHandler.handle.mockRejectedValue(new BetNotFoundError(rollback.betId));

      await deliver(retried(rollback, 99, 'bet.rollback'));

      expect(rabbitmq.publishDeadLetter).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ attempt: DELAYS.length }),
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
    ])('retries on %s and logs it as an error', async (_case, error, errorCode) => {
      settledHandler.handle.mockRejectedValue(error());

      const controls = await deliver(message(settled));

      expectOnly(controls, 'ack');
      expect(rabbitmq.publishRetry).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ errorCode }),
      );
      expect(logs.withMessage('Failed to process bet event')).toEqual([
        expect.objectContaining({ level: 'error', errorCode, action: 'retry' }),
      ]);
    });

    it('sends the retry copy with the type from the payload when the routing key is not a type', async () => {
      settledHandler.handle.mockRejectedValue(new TypeError('boom'));

      // Сообщение опубликовано прямо в очередь: тип известен только из тела события.
      const controls = await deliver(
        message(settled, { fields: { exchange: '', routingKey: BET_EVENTS_QUEUE } }),
      );

      expectOnly(controls, 'ack');
      expect(rabbitmq.publishRetry).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ eventRoutingKey: 'bet.settled', attempt: 1 }),
      );
      expect(
        await metric('bet_event_retry_total', {
          event_type: 'unknown',
          error_code: ErrorCode.UNEXPECTED_ERROR,
        }),
      ).toBe(1);
    });

    it('pauses consumers and returns the message if the retry copy could not be published', async () => {
      settledHandler.handle.mockRejectedValue(new TypeError('boom'));
      rabbitmq.publishRetry.mockRejectedValue(new Error('channel closed'));

      const controls = await deliver(message(settled));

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
      expect(lastDiagnostic()).toMatchObject({ stage: 'PROCESSING_FAILED' });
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
    ])('pauses consumers and returns the message on %s', async (_case, error) => {
      settledHandler.handle.mockRejectedValue(error());

      const controls = await deliver(retried(settled, DELAYS.length, 'bet.settled'));

      expectOnly(controls, 'requeue');
      expect(guard.pauseUntilDatabaseAvailable).toHaveBeenCalledTimes(1);
      // Последняя попытка не ушла в DLQ: недоступность базы попыток не тратит.
      expect(rabbitmq.publishRetry).not.toHaveBeenCalled();
      expect(rabbitmq.publishDeadLetter).not.toHaveBeenCalled();
      expect(logs.withMessage('Database unavailable, event returned to the queue')).toEqual([
        expect.objectContaining({
          level: 'warn',
          errorCode: ErrorCode.DATABASE_UNAVAILABLE,
          retryAttempt: DELAYS.length,
        }),
      ]);
      expect(lastDiagnostic()).toMatchObject({
        stage: 'PROCESSING_FAILED',
        errorCode: ErrorCode.DATABASE_UNAVAILABLE,
      });
    });

    it('rejects the message if handling the failure itself fails', async () => {
      settledHandler.handle.mockRejectedValue(
        new Prisma.PrismaClientInitializationError("Can't reach database server", '7.10.1'),
      );
      guard.pauseUntilDatabaseAvailable.mockRejectedValue(new Error('pause failed'));

      const controls = await deliver(message(settled));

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

    await deliver(message(settled));

    const output = logs.raw.join('\n');
    expect(output).toContain('postgresql://[REDACTED]@db:5432/bets');
    expect(output).not.toContain('pa55word');
  });
});

describe('deliveryOf', () => {
  const queues = new Set([retryQueueName(300), retryQueueName(600)]);

  it('reads the type of a direct delivery from its routing key', () => {
    expect(deliveryOf(message(settled), queues, 2)).toEqual({
      routingKey: 'bet.settled',
      eventType: 'bet.settled',
      attempt: 0,
      ignoredAttempt: undefined,
    });
  });

  it('trusts the original routing key and attempt of our retry copy', () => {
    expect(
      deliveryOf(retried(rollback, 2, 'bet.rollback', retryQueueName(600)), queues, 2),
    ).toEqual({
      routingKey: 'bet.rollback',
      eventType: 'bet.rollback',
      attempt: 2,
      ignoredAttempt: undefined,
    });
  });

  it('ignores an original routing key that is not an event type', () => {
    expect(deliveryOf(retried(settled, 1, 'bet.unknown'), queues, 2)).toMatchObject({
      routingKey: 'retry.300ms',
      eventType: undefined,
      attempt: 1,
    });
  });
});
