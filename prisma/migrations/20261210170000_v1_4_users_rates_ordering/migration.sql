-- Техдок v1.4: пользователи и сессии (§23.3), FK scoring-таблиц на users (§23.4),
-- неизменяемые снимки курсов (§6.6, §28), betVersion вместо event_version (§27.1),
-- stake > 0 (§6.5), расширенный inbox (§26.7), диагностика событий (§24.5, §29.2),
-- журнал действий администратора (§31.2) и раздельные права API и Worker (§31.4).
-- SQL таблиц и индексов сгенерирован `prisma migrate diff`; CHECK, проверка данных и права — вручную.

-- До v1.4 игроков в БД не было: ставки и очки ссылались на произвольные UUID. Внешние ключи
-- на users для таких строк создать нельзя, а придумывать пользователей миграция не должна.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM "bets") OR EXISTS (SELECT 1 FROM "player_scores")
       OR EXISTS (SELECT 1 FROM "score_ledger") OR EXISTS (SELECT 1 FROM "processed_events") THEN
        RAISE EXCEPTION 'Migration v1.4 requires empty scoring tables: bets and scores created before v1.4 reference players that do not exist in users. Recreate the local database (docker compose down -v) and apply the migrations again.';
    END IF;
END
$$;

-- CreateEnum
CREATE TYPE "user_role" AS ENUM ('PLAYER', 'ADMIN');

-- CreateEnum
CREATE TYPE "user_status" AS ENUM ('ACTIVE', 'BLOCKED');

-- AlterTable: event_version -> bet_version (§27.1), версия snapshot курсов (§6.6)
ALTER TABLE "bets" RENAME COLUMN "event_version" TO "bet_version";
ALTER TABLE "bets" RENAME CONSTRAINT "chk_bets_event_version_positive" TO "chk_bets_bet_version_positive";
ALTER TABLE "bets" ADD COLUMN "rate_config_version" VARCHAR(64);

-- AlterTable
ALTER TABLE "processed_events" ADD COLUMN     "bet_id" UUID NOT NULL,
ADD COLUMN     "bet_version" INTEGER NOT NULL,
ADD COLUMN     "schema_version" INTEGER,
ALTER COLUMN "payload_hash" SET NOT NULL;

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "email" VARCHAR(320) NOT NULL,
    "password_hash" VARCHAR(255) NOT NULL,
    "role" "user_role" NOT NULL DEFAULT 'PLAYER',
    "status" "user_status" NOT NULL DEFAULT 'ACTIVE',
    "email_verified_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),
    "user_agent" VARCHAR(512),
    "ip_address" INET,

    CONSTRAINT "auth_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "session_id" UUID NOT NULL,
    "token_hash" VARCHAR(255) NOT NULL,
    "family_id" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "used_at" TIMESTAMPTZ(6),
    "revoked_at" TIMESTAMPTZ(6),
    "replaced_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "currency_rate_snapshots" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "rate_config_version" VARCHAR(64) NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "rate_to_usd" DECIMAL(20,10) NOT NULL,
    "effective_from" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "currency_rate_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "event_diagnostics" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "event_id" UUID,
    "event_type" VARCHAR(50),
    "bet_id" UUID,
    "player_id" UUID,
    "correlation_id" VARCHAR(128),
    "stage" VARCHAR(32) NOT NULL,
    "routing_key" VARCHAR(64),
    "queue" VARCHAR(64),
    "attempt" INTEGER,
    "redelivered" BOOLEAN,
    "error_code" VARCHAR(64),
    "message" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_diagnostics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_audit_log" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "actor_id" UUID,
    "actor" VARCHAR(320) NOT NULL,
    "action" VARCHAR(64) NOT NULL,
    "target" VARCHAR(255),
    "reason" VARCHAR(500),
    "request_id" VARCHAR(128),
    "details" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE INDEX "idx_auth_sessions_user_expires" ON "auth_sessions"("user_id", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_token_hash_key" ON "refresh_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "idx_refresh_tokens_session" ON "refresh_tokens"("session_id");

-- CreateIndex
CREATE INDEX "idx_refresh_tokens_family" ON "refresh_tokens"("family_id");

-- CreateIndex
CREATE INDEX "idx_currency_rate_snapshots_currency_effective" ON "currency_rate_snapshots"("currency", "effective_from" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_currency_rate_snapshots_version_currency" ON "currency_rate_snapshots"("rate_config_version", "currency");

-- CreateIndex
CREATE INDEX "idx_event_diagnostics_event" ON "event_diagnostics"("event_id", "created_at");

-- CreateIndex
CREATE INDEX "idx_event_diagnostics_bet" ON "event_diagnostics"("bet_id");

-- CreateIndex
CREATE INDEX "idx_event_diagnostics_created" ON "event_diagnostics"("created_at");

-- CreateIndex
CREATE INDEX "idx_admin_audit_log_created" ON "admin_audit_log"("created_at");

-- CreateIndex
CREATE INDEX "idx_processed_events_bet_id" ON "processed_events"("bet_id");

-- AddForeignKey
ALTER TABLE "bets" ADD CONSTRAINT "bets_player_id_fkey" FOREIGN KEY ("player_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "score_ledger" ADD CONSTRAINT "score_ledger_player_id_fkey" FOREIGN KEY ("player_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "player_scores" ADD CONSTRAINT "player_scores_player_id_fkey" FOREIGN KEY ("player_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "auth_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_replaced_by_id_fkey" FOREIGN KEY ("replaced_by_id") REFERENCES "refresh_tokens"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "admin_audit_log" ADD CONSTRAINT "admin_audit_log_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- AddCheckConstraints (§6.5, §25.8): stake строго больше нуля.
ALTER TABLE "bets" DROP CONSTRAINT "chk_bets_stake_non_negative";
ALTER TABLE "bets" ADD CONSTRAINT "chk_bets_stake_positive" CHECK ("stake" > 0);

-- Рассчитанная или отменённая ставка хранит курс, его версию, очки и момент расчёта (§7.4).
ALTER TABLE "bets" DROP CONSTRAINT "chk_bets_settlement_data";
ALTER TABLE "bets" ADD CONSTRAINT "chk_bets_settlement_data" CHECK (
    "status" = 'PENDING'
    OR (
        "exchange_rate_usd" IS NOT NULL
        AND "rate_config_version" IS NOT NULL
        AND "score_awarded" IS NOT NULL
        AND "settled_at" IS NOT NULL
    )
);

ALTER TABLE "users"
    ADD CONSTRAINT "chk_users_email_normalized" CHECK ("email" = lower(btrim("email")) AND length("email") > 0);

ALTER TABLE "refresh_tokens"
    ADD CONSTRAINT "chk_refresh_tokens_token_hash" CHECK ("token_hash" ~ '^[0-9a-f]{64}$');

ALTER TABLE "currency_rate_snapshots"
    ADD CONSTRAINT "chk_currency_rate_snapshots_rate_positive" CHECK ("rate_to_usd" > 0),
    ADD CONSTRAINT "chk_currency_rate_snapshots_currency_code" CHECK ("currency" ~ '^[A-Z]{3}$'),
    ADD CONSTRAINT "chk_currency_rate_snapshots_usd_is_one" CHECK ("currency" <> 'USD' OR "rate_to_usd" = 1);

ALTER TABLE "processed_events"
    ADD CONSTRAINT "chk_processed_events_event_type" CHECK ("event_type" IN ('bet.settled', 'bet.rollback')),
    ADD CONSTRAINT "chk_processed_events_bet_version_positive" CHECK ("bet_version" > 0),
    ADD CONSTRAINT "chk_processed_events_schema_version_positive" CHECK ("schema_version" IS NULL OR "schema_version" > 0);

ALTER TABLE "event_diagnostics"
    ADD CONSTRAINT "chk_event_diagnostics_stage" CHECK ("stage" IN (
        'PUBLISH_ACCEPTED', 'PUBLISH_FAILED', 'UNROUTABLE',
        'PROCESSING_SUCCEEDED', 'PROCESSING_FAILED', 'DUPLICATE', 'RETRY_SCHEDULED', 'DEAD_LETTERED'
    ));

ALTER TABLE "admin_audit_log"
    ADD CONSTRAINT "chk_admin_audit_log_action" CHECK (length("action") > 0);

-- Права (§31.1, §31.4). Миграции применяет владелец схемы; API и Worker — разные роли без DDL.
-- Роли общие для кластера: если их заранее создал администратор, они не пересоздаются.
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'tournament_api_access') THEN
        CREATE ROLE tournament_api_access NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'tournament_worker_access') THEN
        CREATE ROLE tournament_worker_access NOLOGIN;
    END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO tournament_api_access, tournament_worker_access;

-- API: IAM, нулевая строка player_scores при регистрации, чтение scoring-таблиц для
-- лидерборда, истории игрока и dev-tools, запись статусов публикации и аудита.
GRANT SELECT, INSERT, UPDATE ON TABLE "users", "auth_sessions", "refresh_tokens" TO tournament_api_access;
GRANT SELECT, INSERT ON TABLE "player_scores" TO tournament_api_access;
GRANT SELECT ON TABLE "bets", "score_ledger", "processed_events", "currency_rate_snapshots"
    TO tournament_api_access;
GRANT SELECT, INSERT ON TABLE "event_diagnostics", "admin_audit_log" TO tournament_api_access;

-- Worker: обработка событий. Журнал, inbox, снимки курсов и аудит только дополняются.
GRANT SELECT ON TABLE "users" TO tournament_worker_access;
GRANT SELECT, INSERT, UPDATE ON TABLE "bets", "player_scores" TO tournament_worker_access;
GRANT SELECT, INSERT ON TABLE "score_ledger", "processed_events", "currency_rate_snapshots", "admin_audit_log"
    TO tournament_worker_access;
-- DELETE только для retention диагностических записей (§24.5).
GRANT SELECT, INSERT, DELETE ON TABLE "event_diagnostics" TO tournament_worker_access;

-- Общая роль v1.0 больше не используется: API и Worker входят в свои роли.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM tournament_app_access;
