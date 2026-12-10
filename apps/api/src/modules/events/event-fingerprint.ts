import { createHash } from 'node:crypto';

import { PreciseDecimal } from '../../common/utils/decimal.util';
import type { BetEvent } from './interfaces/bet-event.interface';

/** Время ISO 8601 после проверки (§5.3): секунды и дробная часть необязательны. */
const ISO_INSTANT =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Отпечаток содержимого события для inbox (§26.7): SHA-256 от бизнес-полей в каноническом
 * виде (стабильный порядок, суммы строками). Повтор того же eventId с тем же отпечатком —
 * дубликат, с другим — integrity error: идентификатор события использован для другого события.
 *
 * Канонический вид не зависит от записи значений: `50.00` и `50`, `10:00:00Z`
 * и `13:00:00+03:00` дают один отпечаток. Не входят в отпечаток транспортные и меняющиеся
 * поля: `occurredAt` (время публикации может измениться при повторной отправке) и
 * `schemaVersion` (формат записи, а не содержание бизнес-события; хранится отдельно).
 */
export function eventFingerprint(event: BetEvent): string {
  const fields =
    event.eventType === 'bet.settled'
      ? [
          event.eventType,
          event.betVersion,
          event.betId,
          event.playerId,
          event.currency,
          canonicalAmount(event.stake),
          canonicalAmount(event.winAmount),
          canonicalInstant(event.settledAt),
        ]
      : [event.eventType, event.betVersion, event.betId, event.playerId];
  return createHash('sha256').update(JSON.stringify(fields), 'utf8').digest('hex');
}

/** Десятичная строка без незначащих нулей: `050.10` → `50.1`. */
export function canonicalAmount(value: string): string {
  return new PreciseDecimal(value).toFixed();
}

/** Момент времени в UTC с дробной частью без хвостовых нулей: `…T13:00:00.500+03:00` → `…T10:00:00.5Z`. */
export function canonicalInstant(value: string): string {
  const match = ISO_INSTANT.exec(value);
  if (!match) {
    return value;
  }
  const [, minutes, seconds = '00', fraction = '', zone] = match;
  // Целые секунды Date хранит точно; дробная часть (до наносекунд) переносится строкой.
  const date = new Date(`${minutes}:${seconds}${zone}`);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  const digits = fraction.replace(/0+$/, '');
  return `${date.toISOString().slice(0, 19)}${digits ? `.${digits}` : ''}Z`;
}
