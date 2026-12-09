import { Injectable } from '@nestjs/common';

import { TransactionRunner } from '../../infrastructure/database/transaction-runner.service';
import { LEADERBOARD_OPERATION } from '../../infrastructure/metrics/metrics.service';

export const LEADERBOARD_SIZE = 100;

export interface LeaderboardRow {
  playerId: string;
  /** NUMERIC(20,6) как строка: точность не теряется. */
  score: string;
}

export interface PlayerStanding {
  playerId: string;
  rank: number;
  score: string;
}

export interface LeaderboardSnapshot {
  top: LeaderboardRow[];
  currentPlayer: PlayerStanding | null;
}

/**
 * SQL-запросы рейтинга (§10.3, §10.4). Сортировка и подсчёт позиции выполняются
 * в PostgreSQL: список игроков в Node.js не загружается (§10.6).
 */
@Injectable()
export class LeaderboardRepository {
  constructor(private readonly transactions: TransactionRunner) {}

  /**
   * Топ и позиция игрока читаются в одной read-only транзакции REPEATABLE READ,
   * поэтому обе части ответа отражают один снимок данных (§10.5, §21.7).
   */
  async snapshot(playerId: string, limit = LEADERBOARD_SIZE): Promise<LeaderboardSnapshot> {
    return this.transactions.readSnapshot(LEADERBOARD_OPERATION, async (tx) => {
      // ORDER BY ссылается на столбцы таблицы через ps.: без префикса PostgreSQL взял бы
      // одноимённые text-псевдонимы из SELECT, отсортировал бы очки как строки
      // («99» выше «130») и не использовал бы индекс idx_player_scores_leaderboard.
      const top = await tx.$queryRaw<Array<{ player_id: string; total_score: string }>>`
        SELECT
          ps.player_id::text AS player_id,
          ps.total_score::text AS total_score
        FROM player_scores ps
        ORDER BY
          ps.total_score DESC,
          ps.player_id ASC
        LIMIT ${limit}
      `;

      const player = await tx.$queryRaw<Array<{ player_id: string; total_score: string }>>`
        SELECT
          ps.player_id::text AS player_id,
          ps.total_score::text AS total_score
        FROM player_scores ps
        WHERE ps.player_id = ${playerId}::uuid
      `;
      const current = player[0];

      let currentPlayer: PlayerStanding | null = null;
      if (current) {
        const score = current.total_score;
        // Число игроков выше по принятому порядку сортировки + 1.
        const position = await tx.$queryRaw<Array<{ rank: bigint }>>`
          SELECT
            COUNT(*) + 1 AS rank
          FROM player_scores ps
          WHERE
            ps.total_score > ${score}::numeric
            OR (
              ps.total_score = ${score}::numeric
              AND ps.player_id < ${playerId}::uuid
            )
        `;
        // Порядок полей — как в примере ответа §10.2.
        currentPlayer = {
          playerId: current.player_id,
          rank: Number(position[0]?.rank ?? 1),
          score,
        };
      }

      return {
        top: top.map((row) => ({ playerId: row.player_id, score: row.total_score })),
        currentPlayer,
      };
    });
  }
}
