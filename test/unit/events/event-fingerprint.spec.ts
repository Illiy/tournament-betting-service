import {
  canonicalAmount,
  canonicalInstant,
  eventFingerprint,
} from '../../../apps/api/src/modules/events/event-fingerprint';
import type {
  BetRollbackEvent,
  BetSettledEvent,
} from '../../../apps/api/src/modules/events/interfaces/bet-event.interface';

const settled: BetSettledEvent = {
  eventId: 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e',
  eventType: 'bet.settled',
  schemaVersion: 1,
  betVersion: 1,
  occurredAt: '2026-12-10T10:00:01.000Z',
  betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
  playerId: '550e8400-e29b-41d4-a716-446655440000',
  currency: 'EUR',
  stake: '50.00',
  winAmount: '120.50',
  settledAt: '2026-12-10T10:00:00.000Z',
};

const rollback: BetRollbackEvent = {
  eventId: '9c31b7e3-56d0-4db6-9a20-6a8bdb9a0021',
  eventType: 'bet.rollback',
  schemaVersion: 1,
  betVersion: 2,
  occurredAt: '2026-12-10T10:05:00.000Z',
  betId: settled.betId,
  playerId: settled.playerId,
};

/** §26.7: отпечаток содержимого события — дубликат или повторно использованный eventId. */
describe('eventFingerprint', () => {
  it('is a SHA-256 hex digest', () => {
    expect(eventFingerprint(settled)).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ['another occurredAt (time of publication)', { occurredAt: '2026-12-10T11:00:00Z' }],
    ['another eventId', { eventId: '00000000-0000-4000-8000-000000000001' }],
    ['the same amounts written differently', { stake: '50', winAmount: '120.500000' }],
    ['the same instant in another time zone', { settledAt: '2026-12-10T13:00:00+03:00' }],
    ['the same instant without seconds', { settledAt: '2026-12-10T10:00Z' }],
    // Версия схемы — формат записи, а не содержание события; хранится отдельной колонкой (§27.1).
    ['the original format without schemaVersion', { schemaVersion: null }],
  ])('does not change with %s', (_case, change) => {
    expect(eventFingerprint({ ...settled, ...change })).toBe(eventFingerprint(settled));
  });

  it.each([
    ['winAmount', { winAmount: '120.51' }],
    ['stake', { stake: '49.99' }],
    ['currency', { currency: 'USD' }],
    ['betId', { betId: '00000000-0000-4000-8000-000000000002' }],
    ['playerId', { playerId: '00000000-0000-4000-8000-000000000003' }],
    ['settledAt', { settledAt: '2026-12-10T10:00:00.001Z' }],
    ['betVersion', { betVersion: 2 }],
  ])('changes with %s', (_case, change) => {
    expect(eventFingerprint({ ...settled, ...change })).not.toBe(eventFingerprint(settled));
  });

  it('separates a rollback from a settlement of the same bet', () => {
    expect(eventFingerprint(rollback)).not.toBe(eventFingerprint(settled));
    expect(eventFingerprint({ ...rollback, occurredAt: '2027-01-01T00:00:00Z' })).toBe(
      eventFingerprint(rollback),
    );
    expect(eventFingerprint({ ...rollback, betVersion: 3 })).not.toBe(eventFingerprint(rollback));
  });

  it.each([
    ['50.00', '50'],
    ['050.10', '50.1'],
    ['0.00000001', '0.00000001'],
    ['0', '0'],
  ])('writes the amount %s as %s', (value, expected) => {
    expect(canonicalAmount(value)).toBe(expected);
  });

  it.each([
    ['2026-12-10T10:00:00.000Z', '2026-12-10T10:00:00Z'],
    ['2026-12-10T10:00:00.500+03:00', '2026-12-10T07:00:00.5Z'],
    ['2026-12-10T10:00:00.123456789Z', '2026-12-10T10:00:00.123456789Z'],
    ['2026-12-10T01:00-02:30', '2026-12-10T03:30:00Z'],
    ['not a timestamp', 'not a timestamp'],
    ['2026-12-10T10:00:00+24:00', '2026-12-10T10:00:00+24:00'],
  ])('writes the instant %s as %s', (value, expected) => {
    expect(canonicalInstant(value)).toBe(expected);
  });
});
