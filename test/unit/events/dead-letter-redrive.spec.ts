import type { GetMessage } from 'amqplib';
import type { PinoLogger } from 'nestjs-pino';

import { HEADERS, QUEUES } from '../../../src/infrastructure/rabbitmq/rabbitmq.constants';
import type { RabbitMQService } from '../../../src/infrastructure/rabbitmq/rabbitmq.service';
import {
  DeadLetterRedriveService,
  type RedriveOptions,
  originQueueOf,
} from '../../../src/modules/events/dead-letter-redrive.service';

let deliveryTag = 0;

/** Сообщение DLQ с заголовками, которые ставит RabbitMQ при dead-lettering. */
function dlqMessage(headers: Record<string, unknown>, messageId = `m-${deliveryTag + 1}`) {
  deliveryTag += 1;
  return {
    content: Buffer.from(JSON.stringify({ messageId }), 'utf8'),
    fields: {
      deliveryTag,
      redelivered: false,
      exchange: 'bet.events.dlx',
      routingKey: 'bet.settled',
      messageCount: 0,
    },
    properties: {
      contentType: 'application/json',
      contentEncoding: 'utf-8',
      messageId,
      correlationId: `corr-${messageId}`,
      type: 'bet.settled',
      appId: 'tournament-betting',
      timestamp: 1_700_000_000,
      headers,
    },
  } as unknown as GetMessage;
}

function rejectedFrom(queue: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    'x-death': [{ count: 1, reason: 'rejected', queue, exchange: '', 'routing-keys': [queue] }],
    'x-first-death-queue': queue,
    'x-first-death-reason': 'rejected',
    'x-first-death-exchange': '',
    'x-last-death-queue': queue,
    'x-last-death-reason': 'rejected',
    'x-last-death-exchange': '',
    ...extra,
  };
}

/** Событие, которое прошло retry-очередь (умерло там по TTL), а затем отклонено из основной. */
function rejectedAfterRetries(errorCode: string): Record<string, unknown> {
  return {
    'x-death': [
      { count: 1, reason: 'rejected', queue: QUEUES.settled, exchange: 'bet.events' },
      { count: 3, reason: 'expired', queue: QUEUES.settledRetry, exchange: 'bet.events.retry' },
    ],
    'x-first-death-queue': QUEUES.settledRetry,
    'x-first-death-reason': 'expired',
    'x-last-death-queue': QUEUES.settled,
    'x-last-death-reason': 'rejected',
    [HEADERS.retryAttempt]: 3,
    [HEADERS.lastErrorCode]: errorCode,
    [HEADERS.traceparent]: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
    [HEADERS.publishId]: 'old-publish-id',
  };
}

describe('originQueueOf', () => {
  it('takes the newest rejected death, not the retry queue the event first died in', () => {
    expect(originQueueOf(dlqMessage(rejectedAfterRetries('DATABASE_TIMEOUT')))).toBe(
      QUEUES.settled,
    );
  });

  it('finds the queue from x-death when the broker sets no x-last-death headers', () => {
    // RabbitMQ до 3.13 не ставит x-last-death-*, а x-first-death-queue указывает на retry-очередь.
    const headers = rejectedAfterRetries('DATABASE_TIMEOUT');
    delete headers['x-last-death-queue'];
    delete headers['x-last-death-reason'];

    expect(originQueueOf(dlqMessage(headers))).toBe(QUEUES.settled);
  });

  it('falls back to x-last-death-queue and then x-first-death-queue', () => {
    expect(originQueueOf(dlqMessage({ 'x-last-death-queue': QUEUES.rollback }))).toBe(
      QUEUES.rollback,
    );
    expect(originQueueOf(dlqMessage({ 'x-first-death-queue': QUEUES.settled }))).toBe(
      QUEUES.settled,
    );
  });

  it('ignores malformed deaths and queues the service does not consume', () => {
    expect(
      originQueueOf(
        dlqMessage({
          'x-death': [null, 'broken', { reason: 'rejected', queue: 'other.queue' }],
          'x-last-death-queue': QUEUES.settledRetry,
        }),
      ),
    ).toBeUndefined();
    expect(originQueueOf(dlqMessage({}))).toBeUndefined();
  });
});

describe('DeadLetterRedriveService', () => {
  let queue: GetMessage[];
  let channel: {
    get: jest.Mock;
    ack: jest.Mock;
    nack: jest.Mock;
    close: jest.Mock;
  };
  let rabbitmq: { openChannel: jest.Mock; publishEvent: jest.Mock };
  let logger: { info: jest.Mock; error: jest.Mock; warn: jest.Mock };
  let service: DeadLetterRedriveService;

  const options = (overrides: Partial<RedriveOptions> = {}): RedriveOptions => ({
    limit: 100,
    scanLimit: 1000,
    dryRun: false,
    ...overrides,
  });

  beforeEach(() => {
    queue = [];
    channel = {
      get: jest.fn(() => Promise.resolve(queue.shift() ?? false)),
      ack: jest.fn(),
      nack: jest.fn(),
      close: jest.fn().mockResolvedValue(undefined),
    };
    rabbitmq = {
      openChannel: jest.fn().mockResolvedValue(channel),
      publishEvent: jest.fn().mockResolvedValue(undefined),
    };
    logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
    service = new DeadLetterRedriveService(
      rabbitmq as unknown as RabbitMQService,
      logger as unknown as PinoLogger,
    );
  });

  it('returns an event to its queue with a fresh retry budget and acks it only after confirm', async () => {
    const message = dlqMessage(rejectedAfterRetries('DATABASE_TIMEOUT'), 'event-1');
    queue.push(message);
    let acked = false;
    rabbitmq.publishEvent.mockImplementation(() => {
      // Подтверждение DLQ-копии только после publisher confirm новой публикации.
      expect(acked).toBe(false);
      return Promise.resolve();
    });
    channel.ack.mockImplementation(() => {
      acked = true;
    });

    const report = await service.redrive(options());

    expect(channel.get).toHaveBeenCalledWith('bet.events.dlq', { noAck: false });
    expect(rabbitmq.publishEvent).toHaveBeenCalledTimes(1);
    const [routingKey, content, properties] = rabbitmq.publishEvent.mock.calls[0] as [
      string,
      Buffer,
      { headers: Record<string, unknown> } & Record<string, unknown>,
    ];
    expect(routingKey).toBe('bet.settled');
    expect(content).toBe(message.content);
    expect(properties).toMatchObject({
      messageId: 'event-1',
      correlationId: 'corr-event-1',
      contentType: 'application/json',
      timestamp: 1_700_000_000,
    });
    expect(properties.headers).toEqual({
      [HEADERS.traceparent]: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      [HEADERS.redriveCount]: 1,
    });
    expect(channel.ack).toHaveBeenCalledWith(message);
    expect(channel.nack).not.toHaveBeenCalled();
    expect(channel.close).toHaveBeenCalled();
    expect(report).toEqual({
      dryRun: false,
      scanned: 1,
      redriven: 1,
      wouldRedrive: 0,
      skipped: 0,
      unknownOrigin: 0,
      items: [
        {
          messageId: 'event-1',
          queue: QUEUES.settled,
          routingKey: 'bet.settled',
          lastErrorCode: 'DATABASE_TIMEOUT',
          retryAttempt: 3,
          redriveCount: 0,
          action: 'redriven',
        },
      ],
    });
  });

  it('increments the redrive counter of an event that was already returned once', async () => {
    queue.push(dlqMessage(rejectedFrom(QUEUES.rollback, { [HEADERS.redriveCount]: 2 })));

    await service.redrive(options());

    const [routingKey, , properties] = rabbitmq.publishEvent.mock.calls[0] as [
      string,
      Buffer,
      { headers: Record<string, unknown> },
    ];
    expect(routingKey).toBe('bet.rollback');
    expect(properties.headers[HEADERS.redriveCount]).toBe(3);
  });

  it('only reports what it would return in dry-run and leaves the DLQ untouched', async () => {
    const first = dlqMessage(rejectedFrom(QUEUES.settled));
    const second = dlqMessage(rejectedFrom(QUEUES.rollback));
    queue.push(first, second);

    const report = await service.redrive(options({ dryRun: true }));

    expect(rabbitmq.publishEvent).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack.mock.calls).toEqual([
      [first, false, true],
      [second, false, true],
    ]);
    expect(report).toMatchObject({ dryRun: true, scanned: 2, redriven: 0, wouldRedrive: 2 });
    expect(report.items.map((item) => item.action)).toEqual(['would_redrive', 'would_redrive']);
  });

  it('keeps messages that do not match the queue or error code filters', async () => {
    const settledTimeout = dlqMessage(rejectedAfterRetries('DATABASE_TIMEOUT'));
    const settledValidation = dlqMessage(
      rejectedFrom(QUEUES.settled, { [HEADERS.lastErrorCode]: 'VALIDATION_FAILED' }),
    );
    const rollback = dlqMessage(rejectedFrom(QUEUES.rollback));
    queue.push(settledTimeout, settledValidation, rollback);

    const report = await service.redrive(
      options({ queue: QUEUES.settled, errorCode: 'DATABASE_TIMEOUT' }),
    );

    expect(rabbitmq.publishEvent).toHaveBeenCalledTimes(1);
    expect(channel.ack).toHaveBeenCalledWith(settledTimeout);
    expect(channel.nack.mock.calls).toEqual([
      [settledValidation, false, true],
      [rollback, false, true],
    ]);
    expect(report).toMatchObject({ scanned: 3, redriven: 1, skipped: 2 });
  });

  it('leaves a message whose origin queue is unknown in the DLQ', async () => {
    const message = dlqMessage({ 'x-first-death-queue': 'someone.else.queue' });
    queue.push(message);

    const report = await service.redrive(options());

    expect(rabbitmq.publishEvent).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(message, false, true);
    expect(report).toMatchObject({ scanned: 1, unknownOrigin: 1 });
    expect(report.items[0]?.action).toBe('unknown_origin');
  });

  it('stops after the limit of returned messages and after the scan limit', async () => {
    queue.push(
      dlqMessage(rejectedFrom(QUEUES.settled)),
      dlqMessage(rejectedFrom(QUEUES.settled)),
      dlqMessage(rejectedFrom(QUEUES.settled)),
    );

    const limited = await service.redrive(options({ limit: 2 }));

    expect(limited).toMatchObject({ scanned: 2, redriven: 2 });
    expect(queue).toHaveLength(1);

    queue.push(
      dlqMessage(rejectedFrom(QUEUES.rollback)),
      dlqMessage(rejectedFrom(QUEUES.rollback)),
    );
    const scanned = await service.redrive(options({ scanLimit: 2, queue: QUEUES.settled }));

    expect(scanned).toMatchObject({ scanned: 2, redriven: 1, skipped: 1 });
    expect(queue).toHaveLength(1);
  });

  it('stops and keeps the message in the DLQ when the copy is not confirmed', async () => {
    const failed = dlqMessage(rejectedFrom(QUEUES.settled));
    const untouched = dlqMessage(rejectedFrom(QUEUES.settled));
    queue.push(failed, untouched);
    rabbitmq.publishEvent.mockRejectedValueOnce(new Error('publish timeout'));

    await expect(service.redrive(options())).rejects.toThrow('publish timeout');

    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(failed, false, true);
    expect(queue).toEqual([untouched]);
    expect(channel.close).toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ queue: QUEUES.settled }),
      'Failed to redrive a DLQ message',
    );
  });

  it('reports a channel closed after the copy was published instead of claiming success', async () => {
    queue.push(dlqMessage(rejectedFrom(QUEUES.settled)));
    channel.ack.mockImplementation(() => {
      throw new Error('Channel closed');
    });

    await expect(service.redrive(options())).rejects.toThrow('Channel closed');

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ queue: QUEUES.settled }),
      'DLQ channel closed after the copy was published, the original stays in the DLQ',
    );
    expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), 'DLQ redrive finished');
  });

  it('still returns kept messages when the channel breaks while reading the DLQ', async () => {
    const kept = dlqMessage(rejectedFrom(QUEUES.settled));
    queue.push(kept);
    channel.get
      .mockImplementationOnce(() => Promise.resolve(queue.shift() ?? false))
      .mockRejectedValueOnce(new Error('Channel closed'));

    await expect(service.redrive(options({ dryRun: true }))).rejects.toThrow('Channel closed');

    expect(channel.nack).toHaveBeenCalledWith(kept, false, true);
    expect(channel.close).toHaveBeenCalled();
  });
});
