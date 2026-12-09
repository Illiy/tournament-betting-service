import { Injectable } from '@nestjs/common';

import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import type { BetEventType } from './interfaces/bet-event.interface';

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
   */
  async claim(tx: TransactionClient, eventId: string, eventType: BetEventType): Promise<boolean> {
    const claimed = await tx.$queryRaw<Array<{ event_id: string }>>`
      INSERT INTO processed_events (event_id, event_type)
      VALUES (${eventId}::uuid, ${eventType})
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id::text AS event_id
    `;
    return claimed.length > 0;
  }
}
