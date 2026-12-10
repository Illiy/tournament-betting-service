import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { BetRollbackEventDto } from '../../../apps/api/src/modules/events/dto/bet-rollback-event.dto';
import { BetSettledEventDto } from '../../../apps/api/src/modules/events/dto/bet-settled-event.dto';

/** Нарушенные правила в виде `поле:правило` — так их видит consumer. */
function violations<T extends object>(dto: new () => T, payload: object): string[] {
  const instance = plainToInstance(dto, payload);
  return validateSync(instance, { whitelist: true, forbidUnknownValues: true }).flatMap((error) =>
    Object.keys(error.constraints ?? {}).map((rule) => `${error.property}:${rule}`),
  );
}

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

/**
 * §5, §26.2: структура событий. Scale сумм по правилам валюты, allowlist валют и поддержка
 * версии схемы проверяются уже разбором события (event-parser.spec.ts).
 */
describe('bet.settled validation', () => {
  it('accepts a valid event', () => {
    expect(violations(BetSettledEventDto, settled)).toEqual([]);
  });

  it.each([
    ['a zero net win', { winAmount: '0' }],
    ['a zero net win with a scale', { winAmount: '0.00' }],
    // Scale валюты здесь не проверяется: 8 знаков допустимы для BTC и отклоняются разбором для EUR.
    ['a win with 8 fraction digits', { winAmount: '0.00000001' }],
    ['the largest amount', { winAmount: '999999999999.99999999' }],
    ['the smallest positive stake', { stake: '0.00000001' }],
    ['an amount below one', { winAmount: '0.5' }],
    ['an uppercase UUID', { betId: '8C8F1E6A-93F5-4B13-9BB0-0E9D7E2A1B01' }],
    ['a UUID of another version', { playerId: '01890a5d-ac96-774b-bcce-b302099a8057' }],
    ['a time zone offset', { settledAt: '2026-12-10T12:00:00+02:00' }],
    ['the largest offset PostgreSQL accepts', { settledAt: '2026-12-10T12:00:00+15:59' }],
    ['the smallest offset PostgreSQL accepts', { settledAt: '2026-12-10T12:00:00-15:59' }],
    ['a timestamp without milliseconds', { occurredAt: '2026-12-10T10:00:01Z' }],
    ['the largest betVersion', { betVersion: 2_147_483_647 }],
    // null — исходный формат задания: проверка, что расширенный формат его не допускает, — в разборе.
    ['the schemaVersion of the original format', { schemaVersion: null }],
    // Неподдерживаемая версия схемы — отдельный постоянный код ошибки разбора, а не нарушение DTO.
    ['a well-formed but unsupported schemaVersion', { schemaVersion: 2 }],
  ])('accepts %s', (_case, change) => {
    expect(violations(BetSettledEventDto, { ...settled, ...change })).toEqual([]);
  });

  it.each([
    ['a number instead of a decimal string', { winAmount: 70.5 }, 'winAmount:isDecimalString'],
    ['a negative amount', { winAmount: '-1.00' }, 'winAmount:isNonNegativeDecimal'],
    ['a negative zero', { winAmount: '-0' }, 'winAmount:isNonNegativeDecimal'],
    ['an exponent', { winAmount: '1e3' }, 'winAmount:isDecimalString'],
    ['13 integer digits', { winAmount: '1000000000000' }, 'winAmount:fitsNumeric20_8'],
    ['a trailing dot', { winAmount: '1.' }, 'winAmount:isDecimalString'],
    ['a leading dot', { winAmount: '.5' }, 'winAmount:isDecimalString'],
    ['a plus sign', { winAmount: '+1.00' }, 'winAmount:isDecimalString'],
    ['spaces', { winAmount: ' 1.00' }, 'winAmount:isDecimalString'],
    ['a comma as the separator', { winAmount: '1,00' }, 'winAmount:isDecimalString'],
    ['a leading zero', { winAmount: '050.10' }, 'winAmount:isDecimalString'],
    ['two zeros', { winAmount: '00' }, 'winAmount:isDecimalString'],
    ['a missing win', { winAmount: undefined }, 'winAmount:isDecimalString'],
    ['a zero stake', { stake: '0.00' }, 'stake:isPositiveDecimal'],
    ['a negative stake', { stake: '-50.00' }, 'stake:isPositiveDecimal'],
    ['a stake of 13 integer digits', { stake: '1000000000000.00' }, 'stake:fitsNumeric20_8'],
    ['a missing stake', { stake: undefined }, 'stake:isDecimalString'],
    ['a numeric stake', { stake: 50 }, 'stake:isDecimalString'],
    ['a stake with a leading zero', { stake: '01.00' }, 'stake:isDecimalString'],
    ['a lowercase currency', { currency: 'eur' }, 'currency:matches'],
    ['a currency of 4 letters', { currency: 'EURO' }, 'currency:matches'],
    ['a non-string currency', { currency: 840 }, 'currency:isString'],
    ['an invalid eventId', { eventId: 'not-a-uuid' }, 'eventId:isAnyUuid'],
    ['a missing betId', { betId: undefined }, 'betId:isAnyUuid'],
    ['the nil UUID', { eventId: '00000000-0000-0000-0000-000000000000' }, 'eventId:isAnyUuid'],
    ['the max UUID', { playerId: 'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF' }, 'playerId:isAnyUuid'],
    ['a betVersion of 0', { betVersion: 0 }, 'betVersion:min'],
    ['a negative betVersion', { betVersion: -1 }, 'betVersion:min'],
    ['a fractional betVersion', { betVersion: 1.5 }, 'betVersion:isInt'],
    ['a string betVersion', { betVersion: '1' }, 'betVersion:isInt'],
    ['a missing betVersion', { betVersion: undefined }, 'betVersion:isInt'],
    ['a betVersion beyond INTEGER', { betVersion: 2_147_483_648 }, 'betVersion:max'],
    ['a schemaVersion of 0', { schemaVersion: 0 }, 'schemaVersion:min'],
    ['a string schemaVersion', { schemaVersion: '1' }, 'schemaVersion:isInt'],
    ['a fractional schemaVersion', { schemaVersion: 1.5 }, 'schemaVersion:isInt'],
    ['a missing schemaVersion', { schemaVersion: undefined }, 'schemaVersion:isInt'],
    ['a schemaVersion beyond INTEGER', { schemaVersion: 2_147_483_648 }, 'schemaVersion:max'],
    ['a date without time', { settledAt: '2026-12-10' }, 'settledAt:isIsoTimestamp'],
    ['a time without zone', { settledAt: '2026-12-10T10:00:00' }, 'settledAt:isIsoTimestamp'],
    ['an impossible date', { settledAt: '2026-02-30T10:00:00Z' }, 'settledAt:isIsoTimestamp'],
    // PostgreSQL отклоняет смещение больше ±15:59: такое событие отклоняет валидация, а не база.
    ['an offset of +16:00', { settledAt: '2026-12-10T10:00:00+16:00' }, 'settledAt:isIsoTimestamp'],
    [
      'an offset of -16:00',
      { occurredAt: '2026-12-10T10:00:00-16:00' },
      'occurredAt:isIsoTimestamp',
    ],
    [
      'an offset of 60 minutes',
      { settledAt: '2026-12-10T10:00:00+01:60' },
      'settledAt:isIsoTimestamp',
    ],
    // В PostgreSQL нет нулевого года («date/time field value out of range»).
    ['the year 0000', { settledAt: '0000-01-01T00:00:00Z' }, 'settledAt:isIsoTimestamp'],
    ['a missing occurredAt', { occurredAt: undefined }, 'occurredAt:isIsoTimestamp'],
    ['a wrong event type', { eventType: 'bet.rollback' }, 'eventType:equals'],
  ])('rejects %s', (_case, change, violation) => {
    expect(violations(BetSettledEventDto, { ...settled, ...change })).toContain(violation);
  });

  it('reports only the decimal grammar for a non-decimal amount, not its sign or range', () => {
    expect(violations(BetSettledEventDto, { ...settled, stake: 'abc', winAmount: 1e20 })).toEqual([
      'stake:isDecimalString',
      'winAmount:isDecimalString',
    ]);
  });

  it('lowercases identifiers, so a rollback matches its own settlement', () => {
    const event = plainToInstance(BetSettledEventDto, {
      ...settled,
      eventId: settled.eventId.toUpperCase(),
      betId: settled.betId.toUpperCase(),
      playerId: settled.playerId.toUpperCase(),
    });
    expect(validateSync(event, { whitelist: true, forbidUnknownValues: true })).toEqual([]);
    expect([event.eventId, event.betId, event.playerId]).toEqual([
      settled.eventId,
      settled.betId,
      settled.playerId,
    ]);
  });

  it('keeps amounts exactly as written: no rounding and no conversion to a number', () => {
    const event = plainToInstance(BetSettledEventDto, {
      ...settled,
      stake: '999999999999.99999999',
      winAmount: '0.10',
    });
    expect(event.stake).toBe('999999999999.99999999');
    expect(event.winAmount).toBe('0.10');
  });

  it('drops fields that are not part of the contract', () => {
    const event = plainToInstance(BetSettledEventDto, { ...settled, injected: '<script>' });
    validateSync(event, { whitelist: true, forbidUnknownValues: true });
    expect(event).not.toHaveProperty('injected');
  });
});

describe('bet.rollback validation', () => {
  it('accepts a valid event and ignores settlement fields', () => {
    const event = plainToInstance(BetRollbackEventDto, { ...rollback, winAmount: '999' });
    expect(validateSync(event, { whitelist: true, forbidUnknownValues: true })).toEqual([]);
    expect(event).not.toHaveProperty('winAmount');
  });

  it('accepts the schemaVersion of the original format', () => {
    expect(violations(BetRollbackEventDto, { ...rollback, schemaVersion: null })).toEqual([]);
  });

  it.each([
    ['a missing playerId', { playerId: undefined }, 'playerId:isAnyUuid'],
    ['an invalid betId', { betId: '123' }, 'betId:isAnyUuid'],
    ['a negative betVersion', { betVersion: -2 }, 'betVersion:min'],
    ['a fractional betVersion', { betVersion: 2.5 }, 'betVersion:isInt'],
    ['a betVersion beyond INTEGER', { betVersion: 2_147_483_648 }, 'betVersion:max'],
    ['a string schemaVersion', { schemaVersion: '1' }, 'schemaVersion:isInt'],
    ['a wrong event type', { eventType: 'bet.settled' }, 'eventType:equals'],
    ['a missing occurredAt', { occurredAt: undefined }, 'occurredAt:isIsoTimestamp'],
  ])('rejects %s', (_case, change, violation) => {
    expect(violations(BetRollbackEventDto, { ...rollback, ...change })).toContain(violation);
  });
});
