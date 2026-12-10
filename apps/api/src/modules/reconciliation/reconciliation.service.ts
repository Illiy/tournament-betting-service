import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import type { Prisma } from '../../infrastructure/database/generated/prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';

/** Расхождение проекции player_scores с журналом score_ledger (§32.2, шаги 1–2). */
export interface ScoreMismatch {
  playerId: string;
  /** Сумма журнала: CREDIT минус DEBIT; 0 у игрока без записей. */
  ledgerTotal: string;
  /** Значение player_scores; null — строки проекции нет. */
  projectedTotal: string | null;
  /** projectedTotal − ledgerTotal. */
  difference: string;
}

export type BetLedgerIssueKind =
  | 'PENDING_COMMITTED'
  | 'MISSING_CREDIT'
  | 'CREDIT_MISMATCH'
  | 'UNEXPECTED_DEBIT'
  | 'MISSING_DEBIT'
  | 'DEBIT_MISMATCH';

/** Ставка, для которой журнал не соответствует статусу и score_awarded (§32.2, шаги 3–4). */
export interface BetLedgerIssue {
  betId: string;
  playerId: string;
  status: string;
  issue: BetLedgerIssueKind;
  scoreAwarded: string | null;
  creditAmount: string | null;
  debitAmount: string | null;
}

/**
 * Рассчитанная ставка, курс которой не совпадает со snapshot, действовавшим на её settled_at
 * (§28.3): версия курсов зарегистрирована задним числом после расчёта или данные правили в
 * обход приложения. Rebuild это не исправляет: очки ставки — бизнес-данные, нужен разбор и
 * корректирующее событие.
 */
export interface BetRateIssue {
  betId: string;
  playerId: string;
  currency: string;
  /** ISO 8601 UTC. */
  settledAt: string;
  /** Версия и курс, по которым ставка рассчитана. */
  rateConfigVersion: string | null;
  exchangeRateUsd: string | null;
  /** Версия, действовавшая на settled_at, и курс валюты в ней; null — версии или валюты нет. */
  expectedRateConfigVersion: string | null;
  expectedRateUsd: string | null;
}

export interface ReconciliationReport {
  checkedAt: string;
  /** Проверено строк player_scores и игроков, встречающихся в журнале. */
  playersChecked: number;
  betsChecked: number;
  scoreMismatches: ScoreMismatch[];
  /** PLAYER без строки player_scores: нарушение §23.3.1. */
  playersWithoutScoreRow: string[];
  /** Строки player_scores у пользователей, которые не PLAYER (ADMIN не участвует в рейтинге). */
  scoreRowsOfNonPlayers: string[];
  betIssues: BetLedgerIssue[];
  rateIssues: BetRateIssue[];
  consistent: boolean;
}

export interface RebuildOptions {
  /** Кто запускает: e-mail или имя оператора — попадает в admin_audit_log. */
  actor: string;
  reason: string;
  /** Ссылка на проверенный backup (путь файла pg_dump и т.п.), §32.3. */
  backup: string;
  /** Ограничить пересчёт этими игроками; пусто — все расхождения. */
  players?: readonly string[];
}

export interface RebuildResult {
  before: ReconciliationReport;
  repaired: Array<{ playerId: string; previous: string | null; rebuilt: string }>;
  after: ReconciliationReport;
}

/** Сколько строк каждого вида печатать в отчёте. */
const REPORT_LIMIT = 1000;

// Время в отчёте — строкой в UTC: не зависит от часового пояса сессии.
const ISO_UTC = 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';

interface CountRow {
  players: bigint;
  bets: bigint;
}

interface BetLedgerRow {
  betId: string;
  playerId: string;
  status: string;
  scoreAwarded: string | null;
  creditAmount: string | null;
  creditPlayerId: string | null;
  debitAmount: string | null;
  debitPlayerId: string | null;
}

/**
 * Сверка журнала очков с проекцией и ставками (§32). Только чтение, кроме rebuild — отдельной
 * административной операции: подтверждение, причина, ссылка на backup, advisory lock,
 * блокировка player_scores от параллельных начислений, аудит и повторная сверка (§32.3).
 * Журнал никогда не меняется: расхождение исправляется пересчётом проекции из журнала.
 */
@Injectable()
export class ReconciliationService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectPinoLogger(ReconciliationService.name) private readonly logger: PinoLogger,
  ) {}

  /** Dry-run: отчёт без изменения данных. */
  async check(): Promise<ReconciliationReport> {
    return this.prisma.$transaction((tx) => this.report(tx), {
      isolationLevel: 'RepeatableRead',
    });
  }

  async rebuild(options: RebuildOptions): Promise<RebuildResult> {
    if (options.reason.trim().length < 5) {
      throw new Error(
        '--reason must describe why the projection is rebuilt (at least 5 characters)',
      );
    }
    if (options.backup.trim() === '') {
      throw new Error('--backup must reference a verified backup taken before the rebuild');
    }
    const before = await this.check();

    const repaired = await this.prisma.$transaction(
      async (tx) => {
        // Один rebuild одновременно и сериализация с начислениями: обработчики событий меняют
        // player_scores, а EXCLUSIVE-блокировка таблицы заставляет их дождаться COMMIT пересчёта.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tournament-betting:reconcile'))`;
        await tx.$executeRawUnsafe('LOCK TABLE player_scores IN EXCLUSIVE MODE');

        // Расхождения перечитываются под блокировкой: отчёт до неё мог устареть.
        const current = await this.report(tx);
        const targets = current.scoreMismatches.filter(
          (row) => !options.players?.length || options.players.includes(row.playerId),
        );
        const missing = current.playersWithoutScoreRow.filter(
          (id) => !options.players?.length || options.players.includes(id),
        );
        const result: RebuildResult['repaired'] = [];

        for (const row of targets) {
          if (row.ledgerTotal.startsWith('-')) {
            // Отрицательная сумма журнала — ошибка бизнес-событий, а не проекции (CHECK total >= 0).
            throw new Error(
              `Ledger total of player ${row.playerId} is negative (${row.ledgerTotal}): fix it with a corrective business event, not with a rebuild`,
            );
          }
          if (row.projectedTotal === null) {
            await tx.$executeRaw`
              INSERT INTO player_scores (player_id, total_score, updated_at)
              VALUES (${row.playerId}::uuid, ${row.ledgerTotal}::numeric, NOW())`;
          } else {
            await tx.$executeRaw`
              UPDATE player_scores
              SET total_score = ${row.ledgerTotal}::numeric, updated_at = NOW()
              WHERE player_id = ${row.playerId}::uuid`;
          }
          result.push({
            playerId: row.playerId,
            previous: row.projectedTotal,
            rebuilt: row.ledgerTotal,
          });
        }
        for (const playerId of missing) {
          if (result.some((row) => row.playerId === playerId)) {
            continue;
          }
          await tx.$executeRaw`
            INSERT INTO player_scores (player_id, total_score, updated_at)
            VALUES (${playerId}::uuid, 0, NOW())`;
          result.push({ playerId, previous: null, rebuilt: '0.000000' });
        }

        await tx.$executeRaw`
          INSERT INTO admin_audit_log (actor, action, target, reason, details)
          VALUES (
            ${options.actor},
            'scores.rebuild',
            'player_scores',
            ${options.reason},
            ${JSON.stringify({ backup: options.backup, players: options.players ?? [], repaired: result })}::jsonb
          )`;
        return result;
      },
      { timeout: 120_000, maxWait: 10_000 },
    );

    this.logger.warn(
      { actor: options.actor, repaired: repaired.length },
      'Player scores projection rebuilt from ledger',
    );
    const after = await this.check();
    return { before, repaired, after };
  }

  private async report(tx: Prisma.TransactionClient): Promise<ReconciliationReport> {
    const scoreMismatches = await tx.$queryRaw<ScoreMismatch[]>`
      WITH ledger AS (
        SELECT player_id,
               SUM(CASE WHEN type = 'CREDIT' THEN amount ELSE -amount END) AS total
        FROM score_ledger
        GROUP BY player_id
      )
      SELECT ps.player_id::text AS "playerId",
             COALESCE(l.total, 0)::numeric(20, 6)::text AS "ledgerTotal",
             ps.total_score::text AS "projectedTotal",
             (ps.total_score - COALESCE(l.total, 0))::numeric(20, 6)::text AS "difference"
      FROM player_scores ps
      LEFT JOIN ledger l ON l.player_id = ps.player_id
      WHERE ps.total_score <> COALESCE(l.total, 0)
      UNION ALL
      SELECT l.player_id::text,
             l.total::numeric(20, 6)::text,
             NULL,
             (0 - l.total)::numeric(20, 6)::text
      FROM ledger l
      LEFT JOIN player_scores ps ON ps.player_id = l.player_id
      WHERE ps.player_id IS NULL
      ORDER BY 1
      LIMIT ${REPORT_LIMIT}`;

    const playersWithoutScoreRow = (
      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT u.id::text AS id
        FROM users u
        LEFT JOIN player_scores ps ON ps.player_id = u.id
        WHERE u.role = 'PLAYER' AND ps.player_id IS NULL
        ORDER BY u.id
        LIMIT ${REPORT_LIMIT}`
    ).map((row) => row.id);

    const scoreRowsOfNonPlayers = (
      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT ps.player_id::text AS id
        FROM player_scores ps
        JOIN users u ON u.id = ps.player_id
        WHERE u.role <> 'PLAYER'
        ORDER BY ps.player_id
        LIMIT ${REPORT_LIMIT}`
    ).map((row) => row.id);

    const betRows = await tx.$queryRaw<BetLedgerRow[]>`
      SELECT b.bet_id::text AS "betId",
             b.player_id::text AS "playerId",
             b.status::text AS status,
             b.score_awarded::text AS "scoreAwarded",
             c.amount::text AS "creditAmount",
             c.player_id::text AS "creditPlayerId",
             d.amount::text AS "debitAmount",
             d.player_id::text AS "debitPlayerId"
      FROM bets b
      LEFT JOIN score_ledger c ON c.bet_id = b.bet_id AND c.type = 'CREDIT'
      LEFT JOIN score_ledger d ON d.bet_id = b.bet_id AND d.type = 'DEBIT'
      WHERE b.status = 'PENDING'
         OR (b.status IN ('SETTLED', 'ROLLED_BACK')
             AND (c.id IS NULL OR c.amount <> b.score_awarded OR c.player_id <> b.player_id))
         OR (b.status = 'SETTLED' AND d.id IS NOT NULL)
         OR (b.status = 'ROLLED_BACK'
             AND (d.id IS NULL OR d.amount <> b.score_awarded OR d.player_id <> b.player_id))
      ORDER BY b.bet_id
      LIMIT ${REPORT_LIMIT}`;

    // Версия, действовавшая на settled_at, выбирается так же, как при расчёте
    // (CurrencyRateSnapshotsRepository.findEffectiveRate): последняя по effective_from.
    const rateIssues = await tx.$queryRaw<BetRateIssue[]>`
      SELECT b.bet_id::text AS "betId",
             b.player_id::text AS "playerId",
             b.currency,
             to_char(b.settled_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS "settledAt",
             b.rate_config_version AS "rateConfigVersion",
             b.exchange_rate_usd::text AS "exchangeRateUsd",
             effective.rate_config_version AS "expectedRateConfigVersion",
             rate.rate_to_usd::text AS "expectedRateUsd"
      FROM bets b
      LEFT JOIN LATERAL (
        SELECT s.rate_config_version
        FROM currency_rate_snapshots s
        WHERE s.currency = 'USD' AND s.effective_from <= b.settled_at
        ORDER BY s.effective_from DESC, s.rate_config_version DESC
        LIMIT 1
      ) AS effective ON TRUE
      LEFT JOIN currency_rate_snapshots rate
        ON rate.rate_config_version = effective.rate_config_version
       AND rate.currency = b.currency
      WHERE b.status IN ('SETTLED', 'ROLLED_BACK')
        AND (effective.rate_config_version IS DISTINCT FROM b.rate_config_version
             OR rate.rate_to_usd IS DISTINCT FROM b.exchange_rate_usd)
      ORDER BY b.bet_id
      LIMIT ${REPORT_LIMIT}`;

    const [counts] = await tx.$queryRaw<CountRow[]>`
      SELECT
        (SELECT COUNT(*) FROM (
           SELECT player_id FROM player_scores UNION SELECT player_id FROM score_ledger
         ) AS p) AS players,
        (SELECT COUNT(*) FROM bets) AS bets`;

    const betIssues = betRows.map((row) => toIssue(row));
    return {
      checkedAt: new Date().toISOString(),
      playersChecked: Number(counts?.players ?? 0n),
      betsChecked: Number(counts?.bets ?? 0n),
      scoreMismatches,
      playersWithoutScoreRow,
      scoreRowsOfNonPlayers,
      betIssues,
      rateIssues,
      consistent:
        scoreMismatches.length === 0 &&
        playersWithoutScoreRow.length === 0 &&
        scoreRowsOfNonPlayers.length === 0 &&
        betIssues.length === 0 &&
        rateIssues.length === 0,
    };
  }
}

function toIssue(row: BetLedgerRow): BetLedgerIssue {
  const base = {
    betId: row.betId,
    playerId: row.playerId,
    status: row.status,
    scoreAwarded: row.scoreAwarded,
    creditAmount: row.creditAmount,
    debitAmount: row.debitAmount,
  };
  if (row.status === 'PENDING') {
    return { ...base, issue: 'PENDING_COMMITTED' };
  }
  if (row.creditAmount === null) {
    return { ...base, issue: 'MISSING_CREDIT' };
  }
  if (row.creditAmount !== row.scoreAwarded || row.creditPlayerId !== row.playerId) {
    return { ...base, issue: 'CREDIT_MISMATCH' };
  }
  if (row.status === 'SETTLED') {
    return { ...base, issue: 'UNEXPECTED_DEBIT' };
  }
  if (row.debitAmount === null) {
    return { ...base, issue: 'MISSING_DEBIT' };
  }
  return { ...base, issue: 'DEBIT_MISMATCH' };
}
