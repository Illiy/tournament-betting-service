import { Injectable } from '@nestjs/common';

import { ScoreInvariantViolationError } from '../../common/exceptions/event-processing.exceptions';
import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';

/**
 * Агрегированный счёт игрока — производная проекция журнала (§6.3).
 * Изменяется только атомарным SQL внутри транзакции ledger (§21.5):
 * никакого чтения счёта в Node.js с последующей записью.
 */
@Injectable()
export class PlayerScoresRepository {
  async credit(tx: TransactionClient, playerId: string, amount: string): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO player_scores (player_id, total_score, updated_at)
      VALUES (${playerId}::uuid, ${amount}::numeric, NOW())
      ON CONFLICT (player_id)
      DO UPDATE SET
        total_score = player_scores.total_score + EXCLUDED.total_score,
        updated_at = NOW()
    `;
  }

  /**
   * Списание с проверкой баланса в том же UPDATE. Если строка не обновлена,
   * бизнес-инвариант нарушен: исключение откатывает всю транзакцию (§21.5).
   */
  async debit(tx: TransactionClient, playerId: string, amount: string): Promise<void> {
    const rows = await tx.$queryRaw<Array<{ player_id: string }>>`
      UPDATE player_scores
      SET
        total_score = total_score - ${amount}::numeric,
        updated_at = NOW()
      WHERE
        player_id = ${playerId}::uuid
        AND total_score >= ${amount}::numeric
      RETURNING player_id::text AS player_id, total_score::text AS total_score
    `;
    if (rows.length === 0) {
      throw new ScoreInvariantViolationError(playerId, amount);
    }
  }
}
