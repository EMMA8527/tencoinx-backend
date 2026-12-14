-- The admin API (D-034, docs-admin-design.md): passwords and authenticators for admins, their sessions, invitation and
-- reset links, login challenges, recovery codes and attempt counters; and an audit log nobody can rewrite.
--
-- Safe on a live database: the new tables are empty, the new columns are nullable with no default (no row is rewritten),
-- and only admin tables, which no customer request reads, are altered. If a lock cannot be had in 5 seconds the whole file
-- rolls back: run `prisma migrate resolve --rolled-back 20261217090000_admin_api`, then deploy again.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "AdminLinkPurpose" AS ENUM ('INVITATION', 'PASSWORD_RESET');

-- DropForeignKey
ALTER TABLE "admin_audit_logs" DROP CONSTRAINT "admin_audit_logs_admin_id_fkey";

-- AlterTable
ALTER TABLE "admin_roles" ADD COLUMN     "system_key" TEXT;

-- AlterTable
ALTER TABLE "admin_users" ADD COLUMN     "password_changed_at" TIMESTAMPTZ,
ADD COLUMN     "password_hash" TEXT,
ADD COLUMN     "totp_confirmed_at" TIMESTAMPTZ,
ADD COLUMN     "totp_last_step" INTEGER,
ADD COLUMN     "totp_secret_enc" TEXT;

-- CreateTable
CREATE TABLE "admin_sessions" (
    "id" UUID NOT NULL,
    "admin_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_active_at" TIMESTAMPTZ NOT NULL,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "stepped_up_at" TIMESTAMPTZ,
    "failed_step_ups" INTEGER NOT NULL DEFAULT 0,
    "revoked_at" TIMESTAMPTZ,
    "revoked_reason" TEXT,

    CONSTRAINT "admin_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_link_tokens" (
    "id" UUID NOT NULL,
    "admin_id" UUID NOT NULL,
    "purpose" "AdminLinkPurpose" NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "used_at" TIMESTAMPTZ,

    CONSTRAINT "admin_link_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_login_challenges" (
    "id" UUID NOT NULL,
    "admin_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "setup_secret_enc" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "used_at" TIMESTAMPTZ,

    CONSTRAINT "admin_login_challenges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_recovery_codes" (
    "id" UUID NOT NULL,
    "admin_id" UUID NOT NULL,
    "code_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "used_at" TIMESTAMPTZ,

    CONSTRAINT "admin_recovery_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_attempt_windows" (
    "key" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL,
    "ends_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "admin_attempt_windows_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_sessions_token_hash_key" ON "admin_sessions"("token_hash");

-- CreateIndex
CREATE INDEX "admin_sessions_admin_id_created_at_idx" ON "admin_sessions"("admin_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "admin_link_tokens_token_hash_key" ON "admin_link_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "admin_link_tokens_admin_id_purpose_idx" ON "admin_link_tokens"("admin_id", "purpose");

-- CreateIndex
CREATE UNIQUE INDEX "admin_login_challenges_token_hash_key" ON "admin_login_challenges"("token_hash");

-- CreateIndex
CREATE INDEX "admin_login_challenges_admin_id_idx" ON "admin_login_challenges"("admin_id");

-- CreateIndex
CREATE UNIQUE INDEX "admin_recovery_codes_admin_id_code_hash_key" ON "admin_recovery_codes"("admin_id", "code_hash");

-- CreateIndex
CREATE INDEX "admin_attempt_windows_ends_at_idx" ON "admin_attempt_windows"("ends_at");

-- CreateIndex
CREATE UNIQUE INDEX "admin_roles_system_key_key" ON "admin_roles"("system_key");

-- CreateIndex
CREATE INDEX "admin_audit_logs_resource_resource_id_created_at_idx" ON "admin_audit_logs"("resource", "resource_id", "created_at");

-- AddForeignKey
ALTER TABLE "admin_audit_logs" ADD CONSTRAINT "admin_audit_logs_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_link_tokens" ADD CONSTRAINT "admin_link_tokens_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_login_challenges" ADD CONSTRAINT "admin_login_challenges_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_recovery_codes" ADD CONSTRAINT "admin_recovery_codes_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The customer search looks for text inside names. Postgres has trusted this extension since 13, so the database's owner
-- may create it. The indexes are in the next two migrations, each alone, because they are built CONCURRENTLY.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- The audit log is append-only: the database refuses to change or remove a row, whoever asks. That is also why its foreign
-- key is RESTRICT above: SET NULL would be an UPDATE, and an admin is disabled, never deleted.
CREATE FUNCTION admin_audit_logs_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'admin_audit_logs is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TRIGGER admin_audit_logs_no_change BEFORE UPDATE OR DELETE ON "admin_audit_logs"
  FOR EACH ROW EXECUTE FUNCTION admin_audit_logs_append_only();

CREATE TRIGGER admin_audit_logs_no_truncate BEFORE TRUNCATE ON "admin_audit_logs"
  FOR EACH STATEMENT EXECUTE FUNCTION admin_audit_logs_append_only();

-- What the API answers with is one of three words.
ALTER TABLE "admin_audit_logs" ADD CONSTRAINT "admin_audit_logs_result_check"
  CHECK ("result" IN ('success', 'failure', 'denied')) NOT VALID;
