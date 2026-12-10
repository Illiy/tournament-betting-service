import {
  EVENT_CLOCK_SKEW_MS,
  eventTimeViolations,
} from '../../../apps/api/src/modules/events/event-time';
import type {
  BetRollbackEvent,
  BetSettledEvent,
} from '../../../apps/api/src/modules/events/interfaces/bet-event.interface';

const RECEIVED_AT = Date.parse('2026-12-10T12:00:00.000Z');

function settled(occurredAt: string, settledAt: string): BetSettledEvent {
  return {
    eventId: 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e',
    eventType: 'bet.settled',
    schemaVersion: 1,
    betVersion: 1,
    occurredAt,
    betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
    playerId: '550e8400-e29b-41d4-a716-446655440000',
    currency: 'EUR',
    stake: '50.00',
    winAmount: '120.50',
    settledAt,
  };
}

function rollback(occurredAt: string): BetRollbackEvent {
  return {
    eventId: '9c31b7e3-56d0-4db6-9a20-6a8bdb9a0021',
    eventType: 'bet.rollback',
    schemaVersion: 1,
    betVersion: 2,
    occurredAt,
    betId: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01',
    playerId: '550e8400-e29b-41d4-a716-446655440000',
  };
}

const at = (offsetMs: number): string => new Date(RECEIVED_AT + offsetMs).toISOString();

/** DEC-023: время события не позже его получения, расчёт ставки не позже публикации события. */
describe('eventTimeViolations', () => {
  it('accepts an event published after the settlement and before it was received', () => {
    expect(eventTimeViolations(settled(at(-1_000), at(-2_000)), RECEIVED_AT)).toEqual([]);
  });

  it('allows the clock skew on both rules, but not a millisecond more', () => {
    expect(
      eventTimeViolations(
        settled(at(EVENT_CLOCK_SKEW_MS), at(2 * EVENT_CLOCK_SKEW_MS)),
        RECEIVED_AT,
      ),
    ).toEqual([]);
    expect(
      eventTimeViolations(
        settled(at(EVENT_CLOCK_SKEW_MS + 1), at(2 * EVENT_CLOCK_SKEW_MS + 2)),
        RECEIVED_AT,
      ),
    ).toEqual(['occurredAt:notInFuture', 'settledAt:notAfterOccurredAt']);
  });

  it('compares moments, not strings: offsets are taken into account', () => {
    // 13:00+03:00 — это 10:00Z: ставка рассчитана за час до публикации события.
    expect(
      eventTimeViolations(
        settled('2026-12-10T11:00:00Z', '2026-12-10T13:00:00+03:00'),
        RECEIVED_AT,
      ),
    ).toEqual([]);
  });

  it('checks only the time of a rollback, which has no settlement time', () => {
    expect(eventTimeViolations(rollback(at(-60_000)), RECEIVED_AT)).toEqual([]);
    expect(eventTimeViolations(rollback(at(EVENT_CLOCK_SKEW_MS + 60_000)), RECEIVED_AT)).toEqual([
      'occurredAt:notInFuture',
    ]);
  });
});
