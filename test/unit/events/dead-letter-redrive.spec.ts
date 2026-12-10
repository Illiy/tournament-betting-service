import type { GetMessage } from 'amqplib';
import type { PinoLogger } from 'nestjs-pino';

import type { PrismaService } from '../../../apps/api/src/infrastructure/database/prisma.service';
import {
  DEAD_LETTER_QUEUES,
  HEADERS,
} from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import type { RabbitMQService } from '../../../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import {
  DeadLetterRedriveService,
  describeDeadLetter,
  DLQ_REPLAY_AUDIT_ACTION,
  type RedriveOptions,
  ReplayNotAuthorizedError,
} from '../../../apps/api/src/modules/events/dead-letter-redrive.service';

const EVENT_ID = 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e';
const BET_ID = '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01';

let deliveryTag = 0;

interface DlqMessageOptions {
  headers?: Record<string, unknown>;
  messageId?: string;
  payload?: unknown;
}

/** Копия в DLQ, опубликованная consumer'ом явно (§29.3): метаданные отказа в заголовках. */
function dlqMessage(options: DlqMessageOptions = {}): GetMessage {
  deliveryTag += 1;
  const messageId =
    options.messageId ?? `0000000${deliveryTag}-0000-4000-8000-000000000000`.slice(-36);
  return {
    content: Buffer.from(JSON.stringify(options.payload ?? { betId: BET_ID }), 'utf8'),
    fields: {
      deliveryTag,
      redelivered: false,
      exchange: 'bet.dlx',
      routingKey: 'failed.settled',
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
      headers: options.headers ?? {},
    },
  } as unknown as GetMessage;
}

function failed(errorCode: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    [HEADERS.errorCode]: errorCode,
    [HEADERS.errorCategory]: 'RETRYABLE',
    [HEADERS.retryAttempt]: 3,
    [HEADERS.failedAt]: '2026-12-10T10:00:00.000Z',
    [HEADERS.originalRoutingKey]: 'bet.settled',
    [HEADERS.eventId]: EVENT_ID,
    [HEADERS.lastErrorCode]: errorCode,
    [HEADERS.lastErrorAt]: '2026-12-10T09:59:00.000Z',
    [HEADERS.traceparent]: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
    [HEADERS.publishId]: 'old-publish-id',
    'x-death': [{ count: 1, reason: 'expired', queue: 'bet.retry.2m.queue' }],
    ...extra,
  };
}

const authorization = { actor: 'ops@example.com', reason: 'rates fixed, incident #12' };

describe('describeDeadLetter', () => {
  it('reads the failure metadata of an explicit DLQ copy', () => {
    expect(
      describeDeadLetter(
        DEAD_LETTER_QUEUES.settled,
        dlqMessage({ headers: failed('BET_NOT_FOUND') }),
      ),
    ).toMatchObject({
      queue: DEAD_LETTER_QUEUES.settled,
      eventId: EVENT_ID,
      betId: BET_ID,
      routingKey: 'bet.settled',
      errorCode: 'BET_NOT_FOUND',
      errorCategory: 'RETRYABLE',
      retryAttempt: 3,
      failedAt: '2026-12-10T10:00:00.000Z',
      redriveCount: 0,
    });
  });

  it('takes the type of a copy that came through the queue DLX from its DLQ', () => {
    // Fallback через DLX очереди: метаданных отказа нет, тип — по DLQ (§29.1).
    expect(
      describeDeadLetter(
        DEAD_LETTER_QUEUES.rollback,
        dlqMessage({ messageId: EVENT_ID, headers: { [HEADERS.lastErrorCode]: 'BET_NOT_FOUND' } }),
      ),
    ).toMatchObject({ routingKey: 'bet.rollback', eventId: EVENT_ID, errorCode: 'BET_NOT_FOUND' });
  });

  it('leaves the type unknown when the original routing key is not the type of its DLQ', () => {
    expect(
      describeDeadLetter(
        DEAD_LETTER_QUEUES.settled,
        dlqMessage({ headers: { [HEADERS.originalRoutingKey]: 'bet.events.queue' } }),
      ).routingKey,
    ).toBeUndefined();
    expect(
      describeDeadLetter(
        DEAD_LETTER_QUEUES.settled,
        dlqMessage({ headers: { [HEADERS.originalRoutingKey]: 'bet.rollback' } }),
      ).routingKey,
    ).toBeUndefined();
  });

  it('ignores a betId that is not a UUID and a body that is not JSON', () => {
    expect(
      describeDeadLetter(DEAD_LETTER_QUEUES.settled, dlqMessage({ payload: { betId: 'x' } })).betId,
    ).toBeUndefined();
    const notJson = dlqMessage();
    (notJson as { content: Buffer }).content = Buffer.from('{', 'utf8');
    expect(describeDeadLetter(DEAD_LETTER_QUEUES.settled, notJson).betId).toBeUndefined();
  });
});

describe('DeadLetterRedriveService', () => {
  let queues: Record<string, GetMessage[]>;
  let channel: { get: jest.Mock; ack: jest.Mock; nack: jest.Mock; close: jest.Mock };
  let rabbitmq: { openChannel: jest.Mock; publishEvent: jest.Mock };
  let prisma: { $executeRaw: jest.Mock };
  let logger: { info: jest.Mock; error: jest.Mock; warn: jest.Mock };
  let service: DeadLetterRedriveService;

  const options = (overrides: Partial<RedriveOptions> = {}): RedriveOptions => ({
    limit: 100,
    scanLimit: 1000,
    ...overrides,
  });

  beforeEach(() => {
    queues = { [DEAD_LETTER_QUEUES.settled]: [], [DEAD_LETTER_QUEUES.rollback]: [] };
    channel = {
      get: jest.fn((queue: string) => {
        const message = queues[queue]?.shift();
        if (message === undefined) {
          return Promise.resolve(false);
        }
        // Как basic.get-ok: сколько сообщений осталось в очереди после выданного.
        message.fields.messageCount = queues[queue]!.length;
        return Promise.resolve(message);
      }),
      ack: jest.fn(),
      nack: jest.fn(),
      close: jest.fn().mockResolvedValue(undefined),
    };
    rabbitmq = {
      openChannel: jest.fn().mockResolvedValue(channel),
      publishEvent: jest.fn().mockResolvedValue(undefined),
    };
    prisma = { $executeRaw: jest.fn().mockResolvedValue(1) };
    logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
    service = new DeadLetterRedriveService(
      rabbitmq as unknown as RabbitMQService,
      prisma as unknown as PrismaService,
      logger as unknown as PinoLogger,
    );
  });

  it('is a dry run by default: nothing is published, acked or audited', async () => {
    queues[DEAD_LETTER_QUEUES.settled]!.push(dlqMessage({ headers: failed('BET_NOT_FOUND') }));

    const report = await service.redrive(options());

    expect(report).toMatchObject({ dryRun: true, scanned: 1, wouldRedrive: 1, redriven: 0 });
    expect(report.items[0]).toMatchObject({ action: 'would_redrive', eventId: EVENT_ID });
    expect(rabbitmq.publishEvent).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledTimes(1);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['no authorization', undefined],
    ['an empty actor', { actor: ' ', reason: 'fix' }],
    ['an empty reason', { actor: 'ops', reason: '' }],
    ['an actorId that is not a UUID', { actor: 'ops', reason: 'fix', actorId: 'admin' }],
  ])('refuses a real replay with %s before touching the DLQ', async (_case, auth) => {
    await expect(
      service.redrive(options({ dryRun: false, authorization: auth })),
    ).rejects.toBeInstanceOf(ReplayNotAuthorizedError);

    expect(rabbitmq.openChannel).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('audits the replay before returning the event, keeps eventId and clears failure metadata', async () => {
    const message = dlqMessage({ messageId: EVENT_ID, headers: failed('DATABASE_TIMEOUT') });
    queues[DEAD_LETTER_QUEUES.settled]!.push(message);
    let acked = false;
    rabbitmq.publishEvent.mockImplementation(() => {
      // Подтверждение DLQ-копии только после publisher confirm новой публикации.
      expect(acked).toBe(false);
      return Promise.resolve();
    });
    channel.ack.mockImplementation(() => {
      acked = true;
    });

    const report = await service.redrive(options({ dryRun: false, authorization }));

    expect(report).toMatchObject({ dryRun: false, redriven: 1, scanned: 1 });
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      rabbitmq.publishEvent.mock.invocationCallOrder[0] ?? 0,
    );
    const [sql, ...params] = prisma.$executeRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    expect(sql.join('?')).toContain('INSERT INTO admin_audit_log');
    expect(params).toEqual([
      null,
      authorization.actor,
      DLQ_REPLAY_AUDIT_ACTION,
      `${DEAD_LETTER_QUEUES.settled},${DEAD_LETTER_QUEUES.rollback}`,
      authorization.reason,
      null,
      expect.any(String),
    ]);

    const [routingKey, content, properties] = rabbitmq.publishEvent.mock.calls[0] as [
      string,
      Buffer,
      { messageId: string; headers: Record<string, unknown> },
    ];
    expect(routingKey).toBe('bet.settled');
    expect(content).toBe(message.content);
    expect(properties.messageId).toBe(EVENT_ID);
    expect(properties.headers).toEqual({
      [HEADERS.eventId]: EVENT_ID,
      [HEADERS.traceparent]: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      [HEADERS.redriveCount]: 1,
    });
    expect(channel.ack).toHaveBeenCalledWith(message);
  });

  it('reads both DLQs by default and one DLQ with --queue', async () => {
    queues[DEAD_LETTER_QUEUES.settled]!.push(dlqMessage({ headers: failed('BET_NOT_FOUND') }));
    queues[DEAD_LETTER_QUEUES.rollback]!.push(
      dlqMessage({
        headers: failed('BET_NOT_FOUND', { [HEADERS.originalRoutingKey]: 'bet.rollback' }),
      }),
    );

    const both = await service.redrive(options());
    expect(both.items.map((item) => item.routingKey)).toEqual(['bet.settled', 'bet.rollback']);

    const callsBefore = channel.get.mock.calls.length;
    const settledOnly = await service.redrive(options({ queue: 'settled' }));
    expect(channel.get.mock.calls.slice(callsBefore).map(([queue]) => queue as string)).toEqual([
      DEAD_LETTER_QUEUES.settled,
    ]);
    expect(settledOnly.scanned).toBe(0);
  });

  it('filters by error code, eventId and betId; others stay in the DLQ', async () => {
    const target = dlqMessage({ messageId: EVENT_ID, headers: failed('RATE_SNAPSHOT_NOT_FOUND') });
    const otherCode = dlqMessage({
      headers: failed('PLAYER_NOT_FOUND', { [HEADERS.eventId]: undefined }),
    });
    queues[DEAD_LETTER_QUEUES.settled]!.push(otherCode, target);

    const byCode = await service.redrive(
      options({
        errorCode: 'RATE_SNAPSHOT_NOT_FOUND',
        eventId: EVENT_ID.toUpperCase(),
        betId: BET_ID,
      }),
    );

    expect(byCode).toMatchObject({ skipped: 1, wouldRedrive: 1 });
    expect(byCode.items.map((item) => item.action)).toEqual(['skipped', 'would_redrive']);
    expect(channel.nack).toHaveBeenCalledTimes(2);
  });

  it('keeps an event of unknown type in the DLQ', async () => {
    queues[DEAD_LETTER_QUEUES.settled]!.push(
      dlqMessage({ headers: { [HEADERS.originalRoutingKey]: 'bet.events.queue' } }),
    );

    const report = await service.redrive(options({ dryRun: false, authorization }));

    expect(report).toMatchObject({ unknownType: 1, redriven: 0 });
    expect(rabbitmq.publishEvent).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledTimes(1);
  });

  it('stops and keeps the message in the DLQ when the copy is not confirmed', async () => {
    const first = dlqMessage({ headers: failed('BET_NOT_FOUND') });
    const second = dlqMessage({ headers: failed('BET_NOT_FOUND') });
    queues[DEAD_LETTER_QUEUES.settled]!.push(first, second);
    rabbitmq.publishEvent.mockRejectedValue(new Error('publisher nack'));

    await expect(service.redrive(options({ dryRun: false, authorization }))).rejects.toThrow(
      'publisher nack',
    );

    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(first, false, true);
    // Второе сообщение не читалось: команда остановилась на первом сбое.
    expect(channel.get).toHaveBeenCalledTimes(1);
    expect(channel.close).toHaveBeenCalledTimes(1);
  });

  it('respects the limit and the scan limit', async () => {
    for (let index = 0; index < 5; index += 1) {
      queues[DEAD_LETTER_QUEUES.settled]!.push(dlqMessage({ headers: failed('BET_NOT_FOUND') }));
    }

    expect((await service.redrive(options({ limit: 2 }))).wouldRedrive).toBe(2);
    expect((await service.redrive(options({ scanLimit: 1, queue: 'settled' }))).scanned).toBe(1);
  });

  it('does not take again an event that failed again and came back during the same run', async () => {
    queues[DEAD_LETTER_QUEUES.settled]!.push(
      dlqMessage({ messageId: EVENT_ID, headers: failed('BET_NOT_FOUND') }),
    );
    // Worker сразу снова не может обработать событие и кладёт новую копию в конец DLQ.
    rabbitmq.publishEvent.mockImplementation(() => {
      queues[DEAD_LETTER_QUEUES.settled]!.push(
        dlqMessage({
          messageId: EVENT_ID,
          headers: failed('BET_NOT_FOUND', { [HEADERS.redriveCount]: 1 }),
        }),
      );
      return Promise.resolve();
    });

    const report = await service.redrive(options({ dryRun: false, authorization }));

    expect(report).toMatchObject({ scanned: 1, redriven: 1 });
    expect(rabbitmq.publishEvent).toHaveBeenCalledTimes(1);
    // Новая копия ждёт следующего запуска с увеличенным счётчиком redrive.
    expect(queues[DEAD_LETTER_QUEUES.settled]).toHaveLength(1);
  });

  it('still takes every message that was in the DLQ at the start', async () => {
    for (let index = 0; index < 3; index += 1) {
      queues[DEAD_LETTER_QUEUES.settled]!.push(dlqMessage({ headers: failed('BET_NOT_FOUND') }));
    }
    rabbitmq.publishEvent.mockImplementation(() => {
      queues[DEAD_LETTER_QUEUES.settled]!.push(dlqMessage({ headers: failed('BET_NOT_FOUND') }));
      return Promise.resolve();
    });

    const report = await service.redrive(options({ dryRun: false, authorization }));

    expect(report).toMatchObject({ scanned: 3, redriven: 3 });
    expect(queues[DEAD_LETTER_QUEUES.settled]).toHaveLength(3);
  });

  it('increments the redrive counter of an event returned before', async () => {
    queues[DEAD_LETTER_QUEUES.settled]!.push(
      dlqMessage({ headers: failed('BET_NOT_FOUND', { [HEADERS.redriveCount]: 2 }) }),
    );

    await service.redrive(options({ dryRun: false, authorization }));

    const [, , properties] = rabbitmq.publishEvent.mock.calls[0] as [
      string,
      Buffer,
      { headers: Record<string, unknown> },
    ];
    expect(properties.headers[HEADERS.redriveCount]).toBe(3);
  });
});
