import { Injectable } from '@nestjs/common';

import { EventIdConflictError } from '../../common/exceptions/event-processing.exceptions';
import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import type { BetEventType } from './interfaces/bet-event.interface';

/** Событие, которое регистрируется в inbox. */
export interface InboxEntry {
  eventId: string;
  eventType: BetEventType;
  /** Отпечаток содержимого (eventFingerprint, DEC-040). */
  fingerprint: string;
}

interface RegisteredEvent {
  event_type: string;
  payload_hash: string | null;
}

/**
 * Inbox: реестр событий, бизнес-эффект которых зафиксирован (§21.2).
 * Регистрация выполняется первым шагом той же транзакции, что и бизнес-изменения.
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
   * а повторно использованный идентификатор: бросается EventIdConflictError (DEC-040).
   * У строк, записанных до появления отпечатка, payload_hash пустой: их повтор — дубликат.
   */
  async claim(tx: TransactionClient, entry: InboxEntry): Promise<boolean> {
    const claimed = await tx.$queryRaw<Array<{ event_id: string }>>`
      INSERT INTO processed_events (event_id, event_type, payload_hash)
      VALUES (${entry.eventId}::uuid, ${entry.eventType}, ${entry.fingerprint})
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
      (registered.event_type !== entry.eventType ||
        (registered.payload_hash !== null && registered.payload_hash !== entry.fingerprint))
    ) {
      throw new EventIdConflictError(entry.eventId, registered.event_type);
    }
    return false;
  }
}
