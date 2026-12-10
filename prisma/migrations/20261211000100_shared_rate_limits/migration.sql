-- CreateTable
CREATE TABLE "rate_limit_counters" (
    "key" VARCHAR(128) NOT NULL,
    "throttler" VARCHAR(32) NOT NULL,
    "hits" INTEGER NOT NULL,
    "window_expires_at" TIMESTAMPTZ(6) NOT NULL,
    "blocked_until" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "rate_limit_counters_pkey" PRIMARY KEY ("key","throttler")
);

-- CreateTable
CREATE TABLE "login_attempts" (
    "email_hash" CHAR(64) NOT NULL,
    "failures" INTEGER NOT NULL,
    "window_started_at" TIMESTAMPTZ(6) NOT NULL,
    "locked_until" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "login_attempts_pkey" PRIMARY KEY ("email_hash")
);

-- CreateIndex
CREATE INDEX "idx_rate_limit_counters_expires" ON "rate_limit_counters"("expires_at");

-- CreateIndex
CREATE INDEX "idx_login_attempts_expires" ON "login_attempts"("expires_at");


-- AddCheckConstraints (§23.11): счётчики не бывают отрицательными, срок строки — не раньше конца
-- окна и блокировки, в login_attempts только SHA-256 email.
ALTER TABLE "rate_limit_counters"
    ADD CONSTRAINT "chk_rate_limit_counters_key" CHECK (length("key") > 0 AND length("throttler") > 0),
    ADD CONSTRAINT "chk_rate_limit_counters_hits_positive" CHECK ("hits" > 0),
    ADD CONSTRAINT "chk_rate_limit_counters_expires" CHECK (
        "expires_at" >= "window_expires_at"
        AND ("blocked_until" IS NULL OR "expires_at" >= "blocked_until")
    );

ALTER TABLE "login_attempts"
    ADD CONSTRAINT "chk_login_attempts_email_hash" CHECK ("email_hash" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_login_attempts_failures_positive" CHECK ("failures" > 0),
    ADD CONSTRAINT "chk_login_attempts_expires" CHECK (
        "expires_at" >= "window_started_at"
        AND ("locked_until" IS NULL OR "expires_at" >= "locked_until")
    );

-- Права (§31.1, §31.4): счётчики пишет и очищает только API (rate limit и блокировка входа).
-- Worker к ним доступа не имеет.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "rate_limit_counters", "login_attempts"
    TO tournament_api_access;
