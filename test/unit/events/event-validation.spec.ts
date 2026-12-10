import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { BetRollbackEventDto } from '../../../src/modules/events/dto/bet-rollback-event.dto';
import { BetSettledEventDto } from '../../../src/modules/events/dto/bet-settled-event.dto';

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

/** §5, §12.1: валидация событий. */
describe('bet.settled validation', () => {
  it('accepts a valid event', () => {
    expect(violations(BetSettledEventDto, settled)).toEqual([]);
  });

  it.each([
    ['a zero win', { winAmount: '0' }],
    ['a win with 8 fraction digits', { winAmount: '0.00000001' }],
    ['the largest amount', { winAmount: '999999999999.99999999' }],
    ['an uppercase UUID', { betId: '8C8F1E6A-93F5-4B13-9BB0-0E9D7E2A1B01' }],
    ['a UUID of another version', { playerId: '01890a5d-ac96-774b-bcce-b302099a8057' }],
    ['a time zone offset', { settledAt: '2026-12-10T12:00:00+02:00' }],
    ['the largest offset PostgreSQL accepts', { settledAt: '2026-12-10T12:00:00+15:59' }],
    ['the smallest offset PostgreSQL accepts', { settledAt: '2026-12-10T12:00:00-15:59' }],
    ['an amount below one', { winAmount: '0.5' }],
    ['a timestamp without milliseconds', { occurredAt: '2026-12-10T10:00:01Z' }],
  ])('accepts %s', (_case, change) => {
    expect(violations(BetSettledEventDto, { ...settled, ...change })).toEqual([]);
  });

  it.each([
    ['a number instead of a decimal string', { winAmount: 120.5 }, 'winAmount:isMoneyAmount'],
    ['a negative amount', { winAmount: '-1.00' }, 'winAmount:isMoneyAmount'],
    ['an exponent', { winAmount: '1e3' }, 'winAmount:isMoneyAmount'],
    ['9 fraction digits', { winAmount: '0.000000001' }, 'winAmount:isMoneyAmount'],
    ['13 integer digits', { winAmount: '1000000000000' }, 'winAmount:isMoneyAmount'],
    ['a trailing dot', { winAmount: '1.' }, 'winAmount:isMoneyAmount'],
    ['spaces', { winAmount: ' 1.00' }, 'winAmount:isMoneyAmount'],
    ['a zero stake', { stake: '0.00' }, 'stake:isPositiveMoneyAmount'],
    ['a missing stake', { stake: undefined }, 'stake:isPositiveMoneyAmount'],
    ['a lowercase currency', { currency: 'eur' }, 'currency:matches'],
    ['a currency of 4 letters', { currency: 'EURO' }, 'currency:matches'],
    ['a non-string currency', { currency: 840 }, 'currency:isString'],
    ['an invalid eventId', { eventId: 'not-a-uuid' }, 'eventId:isAnyUuid'],
    ['a missing betId', { betId: undefined }, 'betId:isAnyUuid'],
    ['a version 0', { eventVersion: 0 }, 'eventVersion:min'],
    ['a fractional version', { eventVersion: 1.5 }, 'eventVersion:isInt'],
    ['a string version', { eventVersion: '1' }, 'eventVersion:isInt'],
    ['a version beyond integer', { eventVersion: 2_147_483_648 }, 'eventVersion:max'],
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
    ['the nil UUID', { eventId: '00000000-0000-0000-0000-000000000000' }, 'eventId:isAnyUuid'],
    ['the max UUID', { playerId: 'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF' }, 'playerId:isAnyUuid'],
    ['a leading zero', { winAmount: '050.10' }, 'winAmount:isMoneyAmount'],
    ['two zeros', { winAmount: '00' }, 'winAmount:isMoneyAmount'],
    ['a stake with a leading zero', { stake: '01.00' }, 'stake:isPositiveMoneyAmount'],
    ['a wrong event type', { eventType: 'bet.rollback' }, 'eventType:equals'],
  ])('rejects %s', (_case, change, violation) => {
    expect(violations(BetSettledEventDto, { ...settled, ...change })).toContain(violation);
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

  it.each([
    ['a missing playerId', { playerId: undefined }, 'playerId:isAnyUuid'],
    ['an invalid betId', { betId: '123' }, 'betId:isAnyUuid'],
    ['a negative version', { eventVersion: -2 }, 'eventVersion:min'],
    ['a wrong event type', { eventType: 'bet.settled' }, 'eventType:equals'],
    ['a missing occurredAt', { occurredAt: undefined }, 'occurredAt:isIsoTimestamp'],
  ])('rejects %s', (_case, change, violation) => {
    expect(violations(BetRollbackEventDto, { ...rollback, ...change })).toContain(violation);
  });
});
