import { Injectable } from '@nestjs/common';

import {
  ScoreInvariantViolationError,
  TotalScoreOutOfRangeError,
} from '../../common/exceptions/event-processing.exceptions';
import { SCORE_LIMIT } from '../../common/utils/decimal.util';
import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';

/** Граница итогового счёта строкой для SQL: NUMERIC(20,6) хранит значения меньше 10^14. */
const TOTAL_SCORE_LIMIT = SCORE_LIMIT.toFixed();

/**
 * Агрегированный счёт игрока — производная проекция журнала (§6.3).
 * Изменяется только атомарным SQL внутри транзакции ledger (§21.5):
 * никакого чтения счёта в Node.js с последующей записью.
 */
@Injectable()
export class PlayerScoresRepository {
  /**
   * Начисление с проверкой границы NUMERIC(20,6) в том же UPSERT. Очки одной ставки уже
   * меньше 10^14 (ScoringService), но их сумма может выйти за границу: тогда строка
   * не обновляется, и вся транзакция откатывается постоянной ошибкой SCORE_OUT_OF_RANGE —
   * вместо ошибки PostgreSQL 22003 «numeric field overflow».
   */
  async credit(tx: TransactionClient, playerId: string, amount: string): Promise<void> {
    const affected = await tx.$executeRaw`
      INSERT INTO player_scores (player_id, total_score, updated_at)
      VALUES (${playerId}::uuid, ${amount}::numeric, NOW())
      ON CONFLICT (player_id)
      DO UPDATE SET
        total_score = player_scores.total_score + EXCLUDED.total_score,
        updated_at = NOW()
      WHERE player_scores.total_score + EXCLUDED.total_score < ${TOTAL_SCORE_LIMIT}::numeric
    `;
    if (affected === 0) {
      throw new TotalScoreOutOfRangeError(playerId, amount);
    }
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
