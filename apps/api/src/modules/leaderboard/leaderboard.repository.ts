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

/**
 * Кто запрашивает рейтинг (§30.1):
 * - player — игрок со строкой рейтинга (позиция есть всегда, в том числе с 0 очков);
 * - not-player — ADMIN: в рейтинге не участвует, currentPlayer = null;
 * - unknown — пользователя нет в базе;
 * - missing-score — игрок без строки player_scores: нарушена целостность (§23.3.1).
 */
export type Viewer =
  | { kind: 'player'; standing: PlayerStanding }
  | { kind: 'not-player' }
  | { kind: 'unknown' }
  | { kind: 'missing-score'; playerId: string };

export interface LeaderboardSnapshot {
  top: LeaderboardRow[];
  viewer: Viewer;
}

/**
 * SQL-запросы рейтинга (§10.3, §10.4). Сортировка и подсчёт позиции выполняются
 * в PostgreSQL: список игроков в Node.js не загружается (§10.6). В рейтинге только
 * пользователи с ролью PLAYER (§30.1), заблокированные игроки остаются в рейтинге.
 */
@Injectable()
export class LeaderboardRepository {
  constructor(private readonly transactions: TransactionRunner) {}

  /**
   * Топ и позиция пользователя читаются в одной read-only транзакции REPEATABLE READ,
   * поэтому обе части ответа отражают один снимок данных (§10.5, §21.7).
   */
  async snapshot(userId: string, limit = LEADERBOARD_SIZE): Promise<LeaderboardSnapshot> {
    return this.transactions.readSnapshot(LEADERBOARD_OPERATION, async (tx) => {
      // ORDER BY ссылается на столбцы таблицы через ps.: без префикса PostgreSQL взял бы
      // одноимённые text-псевдонимы из SELECT, отсортировал бы очки как строки
      // («99» выше «130») и не использовал бы индекс idx_player_scores_leaderboard.
      const top = await tx.$queryRaw<Array<{ player_id: string; total_score: string }>>`
        SELECT
          ps.player_id::text AS player_id,
          ps.total_score::text AS total_score
        FROM player_scores ps
        JOIN users u ON u.id = ps.player_id
        WHERE u.role = 'PLAYER'
        ORDER BY
          ps.total_score DESC,
          ps.player_id ASC
        LIMIT ${limit}
      `;

      const viewerRows = await tx.$queryRaw<
        Array<{ user_id: string; role: string; total_score: string | null }>
      >`
        SELECT
          u.id::text AS user_id,
          u.role::text AS role,
          ps.total_score::text AS total_score
        FROM users u
        LEFT JOIN player_scores ps ON ps.player_id = u.id
        WHERE u.id = ${userId}::uuid
      `;
      const row = viewerRows[0];

      let viewer: Viewer;
      if (!row) {
        viewer = { kind: 'unknown' };
      } else if (row.role !== 'PLAYER') {
        viewer = { kind: 'not-player' };
      } else if (row.total_score === null) {
        viewer = { kind: 'missing-score', playerId: row.user_id };
      } else {
        const score = row.total_score;
        // Число игроков выше по принятому порядку сортировки + 1.
        const position = await tx.$queryRaw<Array<{ rank: bigint }>>`
          SELECT
            COUNT(*) + 1 AS rank
          FROM player_scores ps
          JOIN users u ON u.id = ps.player_id
          WHERE
            u.role = 'PLAYER'
            AND (
              ps.total_score > ${score}::numeric
              OR (
                ps.total_score = ${score}::numeric
                AND ps.player_id < ${row.user_id}::uuid
              )
            )
        `;
        // Порядок полей — как в примере ответа §10.2.
        viewer = {
          kind: 'player',
          standing: {
            playerId: row.user_id,
            rank: Number(position[0]?.rank ?? 1),
            score,
          },
        };
      }

      return {
        top: top.map((entry) => ({ playerId: entry.player_id, score: entry.total_score })),
        viewer,
      };
    });
  }
}
