import { ErrorCode } from '../../../apps/api/src/common/exceptions/error-codes';
import { InvalidEventError } from '../../../apps/api/src/common/exceptions/event-processing.exceptions';
import type { BetEventType } from '../../../apps/api/src/modules/events/interfaces/bet-event.interface';
import {
  contractOf,
  decodePayload,
  EventParser,
  type EventSource,
  positiveInt32,
} from '../../../apps/api/src/modules/events/validation/event-parser';

const RECEIVED_AT = Date.parse('2026-12-10T12:00:00.000Z');
const MESSAGE_ID = 'a3d1c2b4-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

/** Allowlist валют и scale сумм — как CURRENCY_SCALES в окружении тестов. */
const parser = new EventParser(
  new Map([
    ['USD', 2],
    ['EUR', 2],
    ['THB', 2],
    ['BTC', 8],
  ]),
);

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

/** Тело исходного формата задания: без eventId, eventType, schemaVersion, betVersion, occurredAt. */
const originalSettled = {
  betId: settled.betId,
  playerId: settled.playerId,
  currency: 'EUR',
  stake: '50.00',
  winAmount: '70.50',
  settledAt: '2026-12-10T10:00:00.000Z',
};

function source(change: Partial<EventSource> = {}): EventSource {
  return {
    routingEventType: 'bet.settled',
    messageId: MESSAGE_ID,
    betVersionHeader: undefined,
    amqpTimestamp: undefined,
    receivedAtMs: RECEIVED_AT,
    ...change,
  };
}

function parse(payload: object, change: Partial<EventSource> = {}) {
  return parser.parse(payload as Record<string, unknown>, source(change));
}

/** Ошибка разбора: код и детали, по которым событие попадает в DLQ. */
function failure(run: () => unknown): { error: unknown; code?: string; details?: unknown } {
  try {
    run();
  } catch (error) {
    const { code, details } = error as { code?: string; details?: unknown };
    return { error, code, details };
  }
  throw new Error('Expected the event to be rejected');
}

describe('decodePayload', () => {
  it('decodes a JSON object', () => {
    expect(decodePayload(Buffer.from('{"a":1}'))).toEqual({ a: 1 });
  });

  it.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['null', 'null'],
    ['a string', '"bet"'],
    ['a number', '42'],
  ])('rejects %s as MALFORMED_MESSAGE', (_case, body) => {
    const { error, code } = failure(() => decodePayload(Buffer.from(body)));
    expect(error).toBeInstanceOf(InvalidEventError);
    expect(code).toBe(ErrorCode.MALFORMED_MESSAGE);
  });
});

describe('contractOf', () => {
  it('treats a payload without envelope fields as the original format', () => {
    expect(contractOf(originalSettled)).toBe('original');
  });

  it.each(['eventId', 'eventType', 'schemaVersion', 'betVersion', 'occurredAt'])(
    'treats a payload with only %s as the extended format',
    (field) => {
      expect(contractOf({ ...originalSettled, [field]: 1 })).toBe('extended');
    },
  );

  it('does not count a field explicitly set to undefined', () => {
    expect(contractOf({ ...originalSettled, eventId: undefined })).toBe('original');
  });
});

describe('positiveInt32', () => {
  it.each([
    [1, 1],
    ['1', 1],
    ['2147483647', 2_147_483_647],
    [2_147_483_647, 2_147_483_647],
  ])('reads %p as %p', (value, expected) => {
    expect(positiveInt32(value)).toBe(expected);
  });

  it.each([0, -1, 1.5, '0', '01', '1.0', ' 1', '+1', '2147483648', 2_147_483_648, '1e3', null, {}])(
    'rejects %p',
    (value) => {
      expect(positiveInt32(value)).toBeUndefined();
    },
  );
});

/** §5, §26–27: разбор события независимо от Producer. */
describe('EventParser', () => {
  describe('extended format', () => {
    it('parses a settlement with the business fields as sent', () => {
      expect(parse(settled)).toEqual({ contract: 'extended', event: { ...settled } });
    });

    it('parses a rollback and drops settlement fields', () => {
      const { event, contract } = parse(
        { ...rollback, winAmount: '1.00' },
        { routingEventType: 'bet.rollback' },
      );
      expect(contract).toBe('extended');
      expect(event).toEqual({ ...rollback });
    });

    it('takes eventId and betVersion from the body, not from the AMQP message', () => {
      const { event } = parse(settled, { messageId: MESSAGE_ID, betVersionHeader: 7 });
      expect(event.eventId).toBe(settled.eventId);
      expect(event.betVersion).toBe(1);
    });

    it('lowercases the identifiers', () => {
      const { event } = parse({
        ...settled,
        eventId: settled.eventId.toUpperCase(),
        playerId: settled.playerId.toUpperCase(),
      });
      expect(event.eventId).toBe(settled.eventId);
      expect(event.playerId).toBe(settled.playerId);
    });

    it.each([2, 3, 2_147_483_647])(
      'rejects schemaVersion %p as UNSUPPORTED_SCHEMA_VERSION before checking the rest',
      (schemaVersion) => {
        // Остальной payload другой версии схемы может быть устроен иначе: его ошибки не важны.
        const { error, code, details } = failure(() =>
          parse({ schemaVersion, eventType: 'bet.settled', stake: 50 }),
        );
        expect(error).toBeInstanceOf(InvalidEventError);
        expect(code).toBe(ErrorCode.UNSUPPORTED_SCHEMA_VERSION);
        expect(details).toEqual({ schemaVersion, supportedSchemaVersions: [1] });
      },
    );

    it.each([
      ['null', null, 'schemaVersion:isNotNull'],
      ['missing', undefined, 'schemaVersion:isInt'],
      ['0', 0, 'schemaVersion:min'],
      ['a string', '1', 'schemaVersion:isInt'],
      ['a fraction', 1.5, 'schemaVersion:isInt'],
    ])('rejects a %s schemaVersion as VALIDATION_FAILED', (_case, schemaVersion, violation) => {
      const { code, details } = failure(() => parse({ ...settled, schemaVersion }));
      expect(code).toBe(ErrorCode.VALIDATION_FAILED);
      expect((details as { violations: string[] }).violations).toContain(violation);
    });

    it('rejects a missing betVersion', () => {
      const { code, details } = failure(() => parse({ ...settled, betVersion: undefined }));
      expect(code).toBe(ErrorCode.VALIDATION_FAILED);
      expect((details as { violations: string[] }).violations).toContain('betVersion:isInt');
    });

    it('rejects an event type that differs from the routing key', () => {
      const { code, details } = failure(() => parse(settled, { routingEventType: 'bet.rollback' }));
      expect(code).toBe(ErrorCode.EVENT_TYPE_MISMATCH);
      expect(details).toEqual({ receivedEventType: 'bet.settled' });
    });

    it('does not echo a long or non-string event type from the payload', () => {
      expect(failure(() => parse({ ...settled, eventType: 'x'.repeat(500) })).details).toEqual({
        receivedEventType: 'x'.repeat(50),
      });
      expect(failure(() => parse({ ...settled, eventType: { a: 1 } })).details).toEqual({
        receivedEventType: 'object',
      });
    });

    it('takes the type from the body when the routing key is not an event type', () => {
      expect(parse(rollback, { routingEventType: undefined }).event.eventType).toBe('bet.rollback');
    });

    it('rejects an unknown type when the routing key is not an event type either', () => {
      const { code, details } = failure(() =>
        parse({ ...settled, eventType: 'bet.cancelled' }, { routingEventType: undefined }),
      );
      expect(code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(details).toEqual({ violations: ['eventType:isBetEventType'] });
    });

    it('reports field names and rules, never the values', () => {
      const { details } = failure(() =>
        parse({ ...settled, stake: 'secret-stake', currency: 'secret' }),
      );
      expect(JSON.stringify(details)).not.toContain('secret');
      expect((details as { violations: string[] }).violations).toEqual(
        expect.arrayContaining(['stake:isDecimalString', 'currency:matches']),
      );
    });
  });

  describe('original format of the task', () => {
    it('takes eventId from the AMQP messageId and betVersion from x-bet-version', () => {
      const { event, contract } = parse(originalSettled, {
        messageId: MESSAGE_ID.toUpperCase(),
        betVersionHeader: 1,
        amqpTimestamp: Date.parse('2026-12-10T10:00:05.000Z') / 1000,
      });
      expect(contract).toBe('original');
      expect(event).toEqual({
        ...originalSettled,
        eventId: MESSAGE_ID,
        eventType: 'bet.settled',
        schemaVersion: null,
        betVersion: 1,
        occurredAt: '2026-12-10T10:00:05.000Z',
      });
    });

    it('reads x-bet-version written as a string', () => {
      const { event } = parse(
        { betId: settled.betId, playerId: settled.playerId },
        { routingEventType: 'bet.rollback', betVersionHeader: '2' },
      );
      expect(event).toMatchObject({ eventType: 'bet.rollback', betVersion: 2 });
    });

    it('uses the time of receipt when the message has no AMQP timestamp', () => {
      const { event } = parse(originalSettled, { betVersionHeader: 1, amqpTimestamp: undefined });
      expect(event.occurredAt).toBe(new Date(RECEIVED_AT).toISOString());
    });

    it.each([0, -5, 1.5, '1700000000', 253_402_300_800])(
      'ignores an unusable AMQP timestamp %p',
      (amqpTimestamp) => {
        const { event } = parse(originalSettled, { betVersionHeader: 1, amqpTimestamp });
        expect(event.occurredAt).toBe(new Date(RECEIVED_AT).toISOString());
      },
    );

    it('never takes betId as the event identifier', () => {
      const { details } = failure(() =>
        parse(originalSettled, { messageId: undefined, betVersionHeader: 1 }),
      );
      expect((details as { violations: string[] }).violations).toEqual(['messageId:isUuid']);
    });

    it.each([
      ['no messageId', { messageId: undefined, betVersionHeader: 1 }, ['messageId:isUuid']],
      [
        'a messageId that is not a UUID',
        { messageId: 'bet-1', betVersionHeader: 1 },
        ['messageId:isUuid'],
      ],
      ['no x-bet-version', { betVersionHeader: undefined }, ['x-bet-version:isPositiveInteger']],
      ['x-bet-version 0', { betVersionHeader: 0 }, ['x-bet-version:isPositiveInteger']],
      ['x-bet-version "01"', { betVersionHeader: '01' }, ['x-bet-version:isPositiveInteger']],
      [
        'a fractional x-bet-version',
        { betVersionHeader: 1.5 },
        ['x-bet-version:isPositiveInteger'],
      ],
      [
        'x-bet-version beyond INTEGER',
        { betVersionHeader: '2147483648' },
        ['x-bet-version:isPositiveInteger'],
      ],
      [
        'neither',
        { messageId: undefined, betVersionHeader: undefined },
        ['messageId:isUuid', 'x-bet-version:isPositiveInteger'],
      ],
    ])('rejects %s', (_case, change, expected) => {
      const { code, details } = failure(() => parse(originalSettled, change));
      expect(code).toBe(ErrorCode.VALIDATION_FAILED);
      expect((details as { violations: string[] }).violations).toEqual(expected);
    });

    it('cannot determine the type without an event routing key', () => {
      const { code, details } = failure(() =>
        parse(originalSettled, { routingEventType: undefined, betVersionHeader: 1 }),
      );
      expect(code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(details).toEqual({ violations: ['routingKey:isBetEventType'] });
    });

    it('validates the business fields as the extended format does', () => {
      const { details } = failure(() =>
        parse({ ...originalSettled, winAmount: 70.5 }, { betVersionHeader: 1 }),
      );
      expect((details as { violations: string[] }).violations).toEqual([
        'winAmount:isDecimalString',
      ]);
    });
  });

  describe('currency and scale', () => {
    it.each([
      ['USD', '50.00', '0'],
      ['THB', '1500.5', '0.25'],
      ['BTC', '0.00100000', '0.00000001'],
      ['EUR', '50', '70'],
    ])('accepts %s amounts within its scale', (currency, stake, winAmount) => {
      expect(parse({ ...settled, currency, stake, winAmount }).event).toMatchObject({
        currency,
        stake,
        winAmount,
      });
    });

    it('leaves a currency outside the current configuration to the rate snapshot (§28.3)', () => {
      // Валюту могли убрать из конфигурации, пока событие ждало в retry: поддерживается ли
      // она, решит snapshot, действовавший на settledAt, а не текущий список валют Worker.
      expect(
        parse({ ...settled, currency: 'GBP', stake: '50.123', winAmount: '0.12345678' }).event,
      ).toMatchObject({ currency: 'GBP', stake: '50.123', winAmount: '0.12345678' });
    });

    it('still limits amounts of such a currency to the stored precision', () => {
      const { error, code, details } = failure(() =>
        parse({ ...settled, currency: 'GBP', winAmount: '0.123456789' }),
      );
      expect(error).toBeInstanceOf(InvalidEventError);
      expect(code).toBe(ErrorCode.DECIMAL_SCALE_EXCEEDED);
      expect(details).toMatchObject({ currency: 'GBP', maxScale: 8 });
    });

    it.each([
      ['EUR', '70.505', 'winAmount'],
      // Незначащие нули тоже превышают scale: сумма не округляется молча.
      ['EUR', '70.500', 'winAmount'],
      ['USD', '0.001', 'winAmount'],
      ['BTC', '0.000000001', 'winAmount'],
    ])('rejects a %s amount %s as DECIMAL_SCALE_EXCEEDED', (currency, winAmount, field) => {
      const stake = currency === 'BTC' ? '0.001' : '50.00';
      const { error, code, details } = failure(() =>
        parse({ ...settled, currency, stake, winAmount }),
      );
      expect(error).toBeInstanceOf(InvalidEventError);
      expect(code).toBe(ErrorCode.DECIMAL_SCALE_EXCEEDED);
      expect(details).toEqual({
        currency,
        maxScale: currency === 'BTC' ? 8 : 2,
        violations: [`${field}:${ErrorCode.DECIMAL_SCALE_EXCEEDED}`],
      });
    });

    it('lists every amount that exceeds the scale', () => {
      const { details } = failure(() =>
        parse({ ...settled, stake: '50.001', winAmount: '70.501' }),
      );
      expect((details as { violations: string[] }).violations).toEqual([
        'stake:DECIMAL_SCALE_EXCEEDED',
        'winAmount:DECIMAL_SCALE_EXCEEDED',
      ]);
    });

    it('checks the structure before the currency', () => {
      expect(failure(() => parse({ ...settled, currency: 'GBP', stake: '-1' })).code).toBe(
        ErrorCode.VALIDATION_FAILED,
      );
    });

    it('does not check the currency of a rollback, which has none', () => {
      expect(
        parse({ ...rollback, currency: 'GBP' }, { routingEventType: 'bet.rollback' }).event,
      ).not.toHaveProperty('currency');
    });
  });

  describe('time', () => {
    it('rejects an event published in the future', () => {
      const { code, details } = failure(() =>
        parse({ ...settled, occurredAt: '2026-12-10T13:00:00.000Z' }),
      );
      expect(code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(details).toEqual({ violations: ['occurredAt:notInFuture'] });
    });

    it('rejects a settlement time after the publication', () => {
      const { details } = failure(() =>
        parse({ ...settled, settledAt: '2026-12-10T11:00:00.000Z' }),
      );
      expect(details).toEqual({ violations: ['settledAt:notAfterOccurredAt'] });
    });
  });

  it.each<[BetEventType, object]>([
    ['bet.settled', settled],
    ['bet.rollback', rollback],
  ])('returns a %s with its own type', (routingEventType, payload) => {
    expect(parse(payload, { routingEventType }).event.eventType).toBe(routingEventType);
  });
});
