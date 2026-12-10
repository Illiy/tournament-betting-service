import type { BetEvent } from './interfaces/bet-event.interface';

/**
 * Допустимое расхождение часов источника событий и сервиса (DEC-023). Запас покрывает
 * разницу часов и секундную точность AMQP timestamp, из которого берётся occurredAt
 * событий исходного формата.
 */
export const EVENT_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Проверки времени события, которые не выразить декораторами DTO: они сравнивают поля между
 * собой и с моментом получения. Возвращает нарушения в виде `поле:правило`, как валидация DTO.
 *
 * - `occurredAt` не позже момента получения: событие не может произойти в будущем;
 * - `settledAt` не позже `occurredAt`: событие о расчёте публикуется после расчёта.
 */
export function eventTimeViolations(event: BetEvent, receivedAtMs: number): string[] {
  const violations: string[] = [];
  const occurredAtMs = Date.parse(event.occurredAt);
  if (occurredAtMs > receivedAtMs + EVENT_CLOCK_SKEW_MS) {
    violations.push('occurredAt:notInFuture');
  }
  if (
    event.eventType === 'bet.settled' &&
    Date.parse(event.settledAt) > occurredAtMs + EVENT_CLOCK_SKEW_MS
  ) {
    violations.push('settledAt:notAfterOccurredAt');
  }
  return violations;
}
