-- The check for crypto deposits whose webhook never came (B302): how far each wallet company's list has been read, and the
-- deposits it lists that are not settled here yet.
--
-- Existing rows: none is touched. Two new tables and a type, so nothing waits for a lock on a table in use, and the version
-- of the backend before this one ignores them.
--
-- Going back: deploy the version before this one and leave the tables. Rows of missing_wallet_deposits that are OPEN or
-- NEEDS_REVIEW are deposits nobody has settled: settle them before dropping it
-- (scripts/rollback/20261222090000_wallet_deposit_check.sql).

-- CreateEnum
CREATE TYPE "MissingDepositStatus" AS ENUM ('OPEN', 'CREDITED', 'FAILED', 'PARKED', 'NOT_OURS', 'NEEDS_REVIEW');

-- CreateTable
CREATE TABLE "wallet_deposit_scans" (
    "provider" "WalletProviderId" NOT NULL,
    "account_ref" TEXT NOT NULL,
    "checked_through" TIMESTAMPTZ NOT NULL,
    "pass_started_at" TIMESTAMPTZ,
    "pass_since" TIMESTAMPTZ,
    "pass_cursor" TEXT,
    "pass_moved_at" TIMESTAMPTZ,
    "last_completed_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "wallet_deposit_scans_pkey" PRIMARY KEY ("provider","account_ref")
);

-- CreateTable
CREATE TABLE "missing_wallet_deposits" (
    "id" UUID NOT NULL,
    "provider" "WalletProviderId" NOT NULL,
    "account_ref" TEXT NOT NULL,
    "provider_transaction_id" TEXT NOT NULL,
    "status" "MissingDepositStatus" NOT NULL DEFAULT 'OPEN',
    "listed_at" TIMESTAMPTZ,
    "last_result" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_look_at" TIMESTAMPTZ,
    "closed_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "missing_wallet_deposits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "missing_wallet_deposits_provider_next_look_at_id_idx" ON "missing_wallet_deposits"("provider", "next_look_at", "id");

-- CreateIndex
CREATE INDEX "missing_wallet_deposits_status_created_at_idx" ON "missing_wallet_deposits"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "missing_wallet_deposits_provider_provider_transaction_id_key" ON "missing_wallet_deposits"("provider", "provider_transaction_id");

-- Prisma cannot express this: an open row may have nothing to look up, but a closed one is never due again, and an OPEN one
-- always is, so none can be left open and forgotten.
ALTER TABLE "missing_wallet_deposits" ADD CONSTRAINT "missing_wallet_deposits_closed_check" CHECK (
    CASE "status"
        WHEN 'OPEN' THEN "closed_at" IS NULL AND "next_look_at" IS NOT NULL
        WHEN 'NEEDS_REVIEW' THEN "closed_at" IS NULL
        ELSE "closed_at" IS NOT NULL AND "next_look_at" IS NULL
    END
);
