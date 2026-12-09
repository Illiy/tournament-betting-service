import type { PrismaService } from '../../src/infrastructure/database/prisma.service';
import { eventually } from './wait';

/** Строка bets; денежные значения — строки, как их хранит NUMERIC. */
export interface BetRow {
  betId: string;
  playerId: string;
  currency: string;
  stake: string;
  winAmount: string;
  exchangeRateUsd: string | null;
  scoreAwarded: string | null;
  status: 'PENDING' | 'SETTLED' | 'ROLLED_BACK';
  eventVersion: number;
  settledAt: string | null;
}

export interface LedgerRow {
  playerId: string;
  betId: string;
  eventId: string;
  type: 'CREDIT' | 'DEBIT';
  amount: string;
}

const TABLES = ['score_ledger', 'bets', 'player_scores', 'processed_events'] as const;
export type Table = (typeof TABLES)[number];

/** Пустые таблицы перед каждым тестом. */
export async function resetDatabase(prisma: PrismaService): Promise<void> {
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(', ')}`);
}

export async function findBet(prisma: PrismaService, betId: string): Promise<BetRow | null> {
  const rows = await prisma.$queryRaw<BetRow[]>`
    SELECT
      bet_id::text AS "betId",
      player_id::text AS "playerId",
      currency,
      stake::text AS stake,
      win_amount::text AS "winAmount",
      exchange_rate_usd::text AS "exchangeRateUsd",
      score_awarded::text AS "scoreAwarded",
      status::text AS status,
      event_version AS "eventVersion",
      to_char(settled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "settledAt"
    FROM bets
    WHERE bet_id = ${betId}::uuid
  `;
  return rows[0] ?? null;
}

export async function ledgerEntries(
  prisma: PrismaService,
  filter: { betId?: string; playerId?: string } = {},
): Promise<LedgerRow[]> {
  return prisma.$queryRaw<LedgerRow[]>`
    SELECT
      player_id::text AS "playerId",
      bet_id::text AS "betId",
      event_id::text AS "eventId",
      type::text AS type,
      amount::text AS amount
    FROM score_ledger
    WHERE (${filter.betId ?? null}::uuid IS NULL OR bet_id = ${filter.betId ?? null}::uuid)
      AND (${filter.playerId ?? null}::uuid IS NULL OR player_id = ${filter.playerId ?? null}::uuid)
    ORDER BY created_at, type
  `;
}

/** Текущий счёт игрока; null — строки в player_scores нет. */
export async function playerScore(prisma: PrismaService, playerId: string): Promise<string | null> {
  const rows = await prisma.$queryRaw<Array<{ total: string }>>`
    SELECT total_score::text AS total FROM player_scores WHERE player_id = ${playerId}::uuid
  `;
  return rows[0]?.total ?? null;
}

export async function isEventProcessed(prisma: PrismaService, eventId: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ found: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM processed_events WHERE event_id = ${eventId}::uuid) AS found
  `;
  return rows[0]?.found ?? false;
}

export async function countRows(prisma: PrismaService, table: Table): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<Array<{ count: bigint }>>(
    `SELECT COUNT(*) AS count FROM ${table}`,
  );
  return Number(rows[0]?.count ?? 0);
}

/**
 * Инвариант проекции (§6.3, §21.5): для каждого игрока
 * player_scores.total_score = Σ CREDIT − Σ DEBIT из score_ledger.
 * Возвращает расхождения — пустой массив, если их нет.
 */
export async function scoreLedgerMismatches(
  prisma: PrismaService,
): Promise<Array<{ playerId: string; projected: string | null; ledger: string | null }>> {
  return prisma.$queryRaw`
    SELECT
      COALESCE(s.player_id, l.player_id)::text AS "playerId",
      s.total_score::text AS projected,
      l.balance::text AS ledger
    FROM player_scores s
    FULL OUTER JOIN (
      SELECT player_id, SUM(CASE WHEN type = 'CREDIT' THEN amount ELSE -amount END) AS balance
      FROM score_ledger
      GROUP BY player_id
    ) l ON l.player_id = s.player_id
    WHERE s.total_score IS DISTINCT FROM l.balance
  `;
}

/** Прямая установка счёта игрока — только для подготовки исключительных состояний в тестах. */
export async function setPlayerScore(
  prisma: PrismaService,
  playerId: string,
  total: string,
): Promise<void> {
  await prisma.$executeRaw`
    UPDATE player_scores SET total_score = ${total}::numeric WHERE player_id = ${playerId}::uuid
  `;
}

/**
 * Ждёт, пока в тестовой базе не меньше `count` сессий будут заблокированы другими
 * (pg_blocking_pids). Доказывает, что конкурирующая транзакция действительно ждёт
 * блокировку, а не выполнилась последовательно.
 */
export async function waitForBlockedSessions(prisma: PrismaService, count = 1): Promise<void> {
  await eventually(
    async () => {
      const rows = await prisma.$queryRaw<Array<{ blocked: number }>>`
        SELECT COUNT(*)::int AS blocked
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND cardinality(pg_blocking_pids(pid)) > 0
      `;
      const blocked = rows[0]?.blocked ?? 0;
      if (blocked < count) {
        throw new Error(`Expected ${count} blocked session(s), found ${blocked}`);
      }
    },
    { timeoutMs: 10_000, intervalMs: 20 },
  );
}

/** Сколько из указанных ставок уже записано в bets. */
export async function countBets(prisma: PrismaService, betIds: string[]): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ count: number }>>`
    SELECT COUNT(*)::int AS count FROM bets WHERE bet_id = ANY(${betIds}::uuid[])
  `;
  return rows[0]?.count ?? 0;
}
