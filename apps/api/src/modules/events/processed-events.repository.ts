import { Injectable } from '@nestjs/common';

import { EventIdConflictError } from '../../common/exceptions/event-processing.exceptions';
import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import { eventFingerprint } from './event-fingerprint';
import type { BetEvent, BetEventType } from './interfaces/bet-event.interface';

/** Событие, которое регистрируется в inbox (§21.2, §26.7). */
export interface InboxEntry {
  eventId: string;
  eventType: BetEventType;
  /** Отпечаток содержимого (eventFingerprint): SHA-256 канонического бизнес-payload. */
  fingerprint: string;
  /** Версия JSON-схемы; null — исходный формат задания. */
  schemaVersion: number | null;
  betId: string;
  betVersion: number;
}

interface RegisteredEvent {
  event_type: string;
  payload_hash: string;
}

/**
 * Inbox: реестр событий, бизнес-эффект которых зафиксирован (§21.2).
 * Регистрация выполняется первым шагом той же транзакции, что и бизнес-изменения: если
 * транзакция откатывается (ошибка, retry, DLQ), откатывается и строка inbox (§26.6).
 */
@Injectable()
export class ProcessedEventsRepository {
  /**
   * Пытается зарегистрировать событие. `true` — транзакция получила право применить
   * бизнес-эффект; `false` — событие уже обработано, повторять эффект нельзя.
   *
   * При одновременной вставке одного eventId уникальный индекс сериализует транзакции:
   * вторая ждёт COMMIT/ROLLBACK первой.
   *
   * Если eventId уже зарегистрирован с другим типом или другим содержимым, это не дубликат,
   * а повторно использованный идентификатор: бросается EventIdConflictError (§26.7).
   */
  async claim(tx: TransactionClient, entry: InboxEntry): Promise<boolean> {
    const claimed = await tx.$queryRaw<Array<{ event_id: string }>>`
      INSERT INTO processed_events (
        event_id, event_type, payload_hash, schema_version, bet_id, bet_version
      )
      VALUES (
        ${entry.eventId}::uuid,
        ${entry.eventType},
        ${entry.fingerprint},
        ${entry.schemaVersion}::integer,
        ${entry.betId}::uuid,
        ${entry.betVersion}::integer
      )
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id::text AS event_id
    `;
    if (claimed.length > 0) {
      return true;
    }

    const [registered] = await tx.$queryRaw<RegisteredEvent[]>`
      SELECT event_type, payload_hash
      FROM processed_events
      WHERE event_id = ${entry.eventId}::uuid
    `;
    if (
      registered &&
      (registered.event_type !== entry.eventType || registered.payload_hash !== entry.fingerprint)
    ) {
      throw new EventIdConflictError(entry.eventId, registered.event_type);
    }
    return false;
  }
}

/** Строка inbox для события: отпечаток содержимого, версия схемы, ставка и её версия. */
export function inboxEntryOf(event: BetEvent): InboxEntry {
  return {
    eventId: event.eventId,
    eventType: event.eventType,
    fingerprint: eventFingerprint(event),
    schemaVersion: event.schemaVersion,
    betId: event.betId,
    betVersion: event.betVersion,
  };
}
