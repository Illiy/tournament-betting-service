-- Начальная схема Tournament Betting Service (раздел 6 и 21 документации).
-- Таблицы и индексы сгенерированы Prisma из prisma/schema.prisma;
-- CHECK-ограничения в конце файла добавлены вручную: Prisma их не описывает.

-- CreateEnum
CREATE TYPE "bet_status" AS ENUM ('PENDING', 'SETTLED', 'ROLLED_BACK');

-- CreateEnum
CREATE TYPE "ledger_entry_type" AS ENUM ('CREDIT', 'DEBIT');

-- CreateTable
CREATE TABLE "bets" (
    "bet_id" UUID NOT NULL,
    "player_id" UUID NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "stake" DECIMAL(20,8) NOT NULL,
    "win_amount" DECIMAL(20,8) NOT NULL,
    "exchange_rate_usd" DECIMAL(20,10),
    "score_awarded" DECIMAL(20,6),
    "status" "bet_status" NOT NULL,
    "event_version" INTEGER NOT NULL,
    "settled_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bets_pkey" PRIMARY KEY ("bet_id")
);

-- CreateTable
CREATE TABLE "score_ledger" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "player_id" UUID NOT NULL,
    "bet_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "type" "ledger_entry_type" NOT NULL,
    "amount" DECIMAL(20,6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "score_ledger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "player_scores" (
    "player_id" UUID NOT NULL,
    "total_score" DECIMAL(20,6) NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "player_scores_pkey" PRIMARY KEY ("player_id")
);

-- CreateTable
CREATE TABLE "processed_events" (
    "event_id" UUID NOT NULL,
    "event_type" VARCHAR(50) NOT NULL,
    "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);

-- CreateIndex
CREATE INDEX "idx_bets_player_id" ON "bets"("player_id");

-- CreateIndex
CREATE UNIQUE INDEX "score_ledger_event_id_key" ON "score_ledger"("event_id");

-- CreateIndex
CREATE INDEX "idx_score_ledger_player_history" ON "score_ledger"("player_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "uq_score_ledger_bet_type" ON "score_ledger"("bet_id", "type");

-- CreateIndex
CREATE INDEX "idx_player_scores_leaderboard" ON "player_scores"("total_score" DESC, "player_id" ASC);

-- AddForeignKey
ALTER TABLE "score_ledger" ADD CONSTRAINT "score_ledger_bet_id_fkey" FOREIGN KEY ("bet_id") REFERENCES "bets"("bet_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "score_ledger" ADD CONSTRAINT "score_ledger_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "processed_events"("event_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddCheckConstraints (§6.5, §21.6)
ALTER TABLE "bets"
    ADD CONSTRAINT "chk_bets_stake_non_negative" CHECK ("stake" >= 0),
    ADD CONSTRAINT "chk_bets_win_amount_non_negative" CHECK ("win_amount" >= 0),
    ADD CONSTRAINT "chk_bets_score_awarded_non_negative" CHECK ("score_awarded" >= 0),
    ADD CONSTRAINT "chk_bets_exchange_rate_positive" CHECK ("exchange_rate_usd" > 0),
    ADD CONSTRAINT "chk_bets_event_version_positive" CHECK ("event_version" > 0),
    ADD CONSTRAINT "chk_bets_currency_code" CHECK ("currency" ~ '^[A-Z]{3}$'),
    -- Рассчитанная или отменённая ставка обязана хранить данные для компенсации (§7.4).
    ADD CONSTRAINT "chk_bets_settlement_data" CHECK (
        "status" = 'PENDING'
        OR ("exchange_rate_usd" IS NOT NULL AND "score_awarded" IS NOT NULL AND "settled_at" IS NOT NULL)
    );

ALTER TABLE "score_ledger"
    ADD CONSTRAINT "chk_score_ledger_amount_non_negative" CHECK ("amount" >= 0);

-- Допустимо, потому что rollback списывает ровно начисленное и всё идёт в транзакциях (§6.5).
ALTER TABLE "player_scores"
    ADD CONSTRAINT "chk_player_scores_total_non_negative" CHECK ("total_score" >= 0);
