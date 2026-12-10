import { Injectable } from '@nestjs/common';

import { PrismaService } from '../../infrastructure/database/prisma.service';

const ISO_UTC = 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';

export interface DiagnosticRecord {
  id: string;
  eventId: string | null;
  eventType: string | null;
  betId: string | null;
  playerId: string | null;
  correlationId: string | null;
  stage: string;
  routingKey: string | null;
  queue: string | null;
  attempt: number | null;
  redelivered: boolean | null;
  errorCode: string | null;
  message: string | null;
  createdAt: string;
}

export interface ProcessedEventRecord {
  eventId: string;
  eventType: string;
  betId: string;
  betVersion: number;
  schemaVersion: number | null;
  processedAt: string;
}

export interface LedgerRecord {
  id: string;
  playerId: string;
  betId: string;
  eventId: string;
  type: string;
  /** NUMERIC строкой: точность не теряется. */
  amount: string;
  createdAt: string;
}

export interface BetRecord {
  betId: string;
  playerId: string;
  currency: string;
  stake: string;
  winAmount: string;
  exchangeRateUsd: string | null;
  rateConfigVersion: string | null;
  scoreAwarded: string | null;
  status: string;
  betVersion: number;
  settledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserRecord {
  id: string;
  email: string;
  role: string;
  status: string;
  createdAt: string;
  /** Очки игрока; null — ADMIN (в рейтинге не участвует). */
  totalScore: string | null;
}

export interface BetFilter {
  playerId?: string;
  status?: string;
  limit: number;
  offset: number;
}

export interface UserFilter {
  role?: string;
  status?: string;
  search?: string;
  limit: number;
  offset: number;
}

interface DiagnosticRow {
  id: string;
  event_id: string | null;
  event_type: string | null;
  bet_id: string | null;
  player_id: string | null;
  correlation_id: string | null;
  stage: string;
  routing_key: string | null;
  queue: string | null;
  attempt: number | null;
  redelivered: boolean | null;
  error_code: string | null;
  message: string | null;
  created_at: string;
}

const toDiagnostic = (row: DiagnosticRow): DiagnosticRecord => ({
  id: row.id,
  eventId: row.event_id,
  eventType: row.event_type,
  betId: row.bet_id,
  playerId: row.player_id,
  correlationId: row.correlation_id,
  stage: row.stage,
  routingKey: row.routing_key,
  queue: row.queue,
  attempt: row.attempt,
  redelivered: row.redelivered,
  errorCode: row.error_code,
  message: row.message,
  createdAt: row.created_at,
});

interface LedgerRow {
  id: string;
  player_id: string;
  bet_id: string;
  event_id: string;
  type: string;
  amount: string;
  created_at: string;
}

const toLedger = (row: LedgerRow): LedgerRecord => ({
  id: row.id,
  playerId: row.player_id,
  betId: row.bet_id,
  eventId: row.event_id,
  type: row.type,
  amount: row.amount,
  createdAt: row.created_at,
});

/**
 * Чтение для Developer Console (§24.4): только SELECT с фиксированными запросами и пагинацией.
 * Хеши (password_hash, payload_hash, token_hash) не читаются. Пул `api`.
 */
@Injectable()
export class DevToolsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async diagnostics(filter: {
    eventId?: string;
    betId?: string;
    limit: number;
  }): Promise<DiagnosticRecord[]> {
    const eventId = filter.eventId ?? null;
    const betId = filter.betId ?? null;
    const rows = await this.prisma.api.$queryRaw<DiagnosticRow[]>`
      SELECT
        id::text AS id,
        event_id::text AS event_id,
        event_type,
        bet_id::text AS bet_id,
        player_id::text AS player_id,
        correlation_id,
        stage,
        routing_key,
        queue,
        attempt,
        redelivered,
        error_code,
        message,
        to_char(created_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS created_at
      FROM event_diagnostics
      WHERE (${eventId}::uuid IS NULL OR event_id = ${eventId}::uuid)
        AND (${betId}::uuid IS NULL OR bet_id = ${betId}::uuid)
      ORDER BY created_at DESC, id DESC
      LIMIT ${filter.limit}
    `;
    return rows.map(toDiagnostic);
  }

  async processedEvent(eventId: string): Promise<ProcessedEventRecord | null> {
    const rows = await this.prisma.api.$queryRaw<
      Array<{
        event_id: string;
        event_type: string;
        bet_id: string;
        bet_version: number;
        schema_version: number | null;
        processed_at: string;
      }>
    >`
      SELECT
        event_id::text AS event_id,
        event_type,
        bet_id::text AS bet_id,
        bet_version,
        schema_version,
        to_char(processed_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS processed_at
      FROM processed_events
      WHERE event_id = ${eventId}::uuid
    `;
    const row = rows[0];
    return row
      ? {
          eventId: row.event_id,
          eventType: row.event_type,
          betId: row.bet_id,
          betVersion: row.bet_version,
          schemaVersion: row.schema_version,
          processedAt: row.processed_at,
        }
      : null;
  }

  async ledgerByEvent(eventId: string): Promise<LedgerRecord[]> {
    const rows = await this.prisma.api.$queryRaw<LedgerRow[]>`
      SELECT
        id::text AS id,
        player_id::text AS player_id,
        bet_id::text AS bet_id,
        event_id::text AS event_id,
        type::text AS type,
        amount::text AS amount,
        to_char(created_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS created_at
      FROM score_ledger
      WHERE event_id = ${eventId}::uuid
      ORDER BY created_at ASC, id ASC
    `;
    return rows.map(toLedger);
  }

  async ledgerByPlayer(
    playerId: string,
    page: { limit: number; offset: number },
  ): Promise<LedgerRecord[]> {
    const rows = await this.prisma.api.$queryRaw<LedgerRow[]>`
      SELECT
        id::text AS id,
        player_id::text AS player_id,
        bet_id::text AS bet_id,
        event_id::text AS event_id,
        type::text AS type,
        amount::text AS amount,
        to_char(created_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS created_at
      FROM score_ledger
      WHERE player_id = ${playerId}::uuid
      ORDER BY created_at DESC, id DESC
      LIMIT ${page.limit} OFFSET ${page.offset}
    `;
    return rows.map(toLedger);
  }

  async bets(filter: BetFilter): Promise<BetRecord[]> {
    const playerId = filter.playerId ?? null;
    const status = filter.status ?? null;
    const rows = await this.prisma.api.$queryRaw<
      Array<{
        bet_id: string;
        player_id: string;
        currency: string;
        stake: string;
        win_amount: string;
        exchange_rate_usd: string | null;
        rate_config_version: string | null;
        score_awarded: string | null;
        status: string;
        bet_version: number;
        settled_at: string | null;
        created_at: string;
        updated_at: string;
      }>
    >`
      SELECT
        bet_id::text AS bet_id,
        player_id::text AS player_id,
        currency,
        stake::text AS stake,
        win_amount::text AS win_amount,
        exchange_rate_usd::text AS exchange_rate_usd,
        rate_config_version,
        score_awarded::text AS score_awarded,
        status::text AS status,
        bet_version,
        to_char(settled_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS settled_at,
        to_char(created_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS created_at,
        to_char(updated_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS updated_at
      FROM bets
      WHERE (${playerId}::uuid IS NULL OR player_id = ${playerId}::uuid)
        AND (${status}::text IS NULL OR status::text = ${status}::text)
      ORDER BY updated_at DESC, bet_id ASC
      LIMIT ${filter.limit} OFFSET ${filter.offset}
    `;
    return rows.map((row) => ({
      betId: row.bet_id,
      playerId: row.player_id,
      currency: row.currency,
      stake: row.stake,
      winAmount: row.win_amount,
      exchangeRateUsd: row.exchange_rate_usd,
      rateConfigVersion: row.rate_config_version,
      scoreAwarded: row.score_awarded,
      status: row.status,
      betVersion: row.bet_version,
      settledAt: row.settled_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  async userExists(id: string): Promise<boolean> {
    const rows = await this.prisma.api.$queryRaw<Array<{ id: string }>>`
      SELECT id::text AS id FROM users WHERE id = ${id}::uuid
    `;
    return rows.length > 0;
  }

  /** Пользователи без password_hash; поиск — подстрока email без учёта регистра, без LIKE-шаблонов. */
  async users(filter: UserFilter): Promise<UserRecord[]> {
    const role = filter.role ?? null;
    const status = filter.status ?? null;
    const search = filter.search?.toLowerCase() ?? null;
    const rows = await this.prisma.api.$queryRaw<
      Array<{
        id: string;
        email: string;
        role: string;
        status: string;
        created_at: string;
        total_score: string | null;
      }>
    >`
      SELECT
        u.id::text AS id,
        u.email,
        u.role::text AS role,
        u.status::text AS status,
        to_char(u.created_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS created_at,
        ps.total_score::text AS total_score
      FROM users u
      LEFT JOIN player_scores ps ON ps.player_id = u.id
      WHERE (${role}::text IS NULL OR u.role::text = ${role}::text)
        AND (${status}::text IS NULL OR u.status::text = ${status}::text)
        AND (${search}::text IS NULL OR strpos(u.email, ${search}::text) > 0)
      ORDER BY u.created_at DESC, u.id ASC
      LIMIT ${filter.limit} OFFSET ${filter.offset}
    `;
    return rows.map((row) => ({
      id: row.id,
      email: row.email,
      role: row.role,
      status: row.status,
      createdAt: row.created_at,
      totalScore: row.total_score,
    }));
  }
}
