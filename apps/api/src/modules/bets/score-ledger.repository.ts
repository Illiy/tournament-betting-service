import { Injectable } from '@nestjs/common';

import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import type { LedgerEntryType } from './enums/ledger-entry-type.enum';

export interface NewLedgerEntry {
  playerId: string;
  betId: string;
  eventId: string;
  type: LedgerEntryType;
  /** Положительная величина операции: направление задаёт type (§6.2). */
  amount: string;
}

/**
 * Append-only журнал очков (§2.5, §6.2). Записи только добавляются:
 * методов изменения и удаления нет, отмена — компенсирующая запись DEBIT.
 */
@Injectable()
export class ScoreLedgerRepository {
  async insert(tx: TransactionClient, entry: NewLedgerEntry): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO score_ledger (player_id, bet_id, event_id, type, amount, created_at)
      VALUES (
        ${entry.playerId}::uuid,
        ${entry.betId}::uuid,
        ${entry.eventId}::uuid,
        ${entry.type}::ledger_entry_type,
        ${entry.amount}::numeric,
        NOW()
      )
    `;
  }
}
