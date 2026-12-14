-- Support-only sign-in for a frozen customer (D-039; docs-admin-design.md, section 9).
--
-- Existing rows: every session becomes FULL, which is what it is. Both columns have a constant default or none, so no table is
-- rewritten. The version of the backend before this one ignores them.
--
-- Locks: ACCESS EXCLUSIVE on user_sessions and support_messages for a moment. BEGIN is written out because Prisma does not
-- promise one transaction for a file: if anything fails, such as a lock that cannot be had in 5 seconds, nothing is kept.
-- Then run `prisma migrate resolve --rolled-back 20261224090000_support_sessions`, and deploy again.
--
-- Going back: run scripts/rollback/20261224090000_support_sessions.sql BEFORE the version before this one serves requests,
-- not after. That version knows no scope: once a freeze is lifted it would take a support-only session for a full one.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "SessionScope" AS ENUM ('FULL', 'SUPPORT');

-- AlterTable
ALTER TABLE "user_sessions" ADD COLUMN "scope" "SessionScope" NOT NULL DEFAULT 'FULL';

-- AlterTable
ALTER TABLE "support_messages" ADD COLUMN "emailed_at" TIMESTAMPTZ;

-- A session opens what it was made to open, whatever the code does: its scope never changes, and the end of a support-only
-- one never moves further away.
CREATE FUNCTION user_sessions_keep_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.scope <> OLD.scope THEN
    RAISE EXCEPTION 'the scope of a session does not change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.scope = 'SUPPORT' AND (NEW.expires_at IS NULL OR NEW.expires_at > OLD.expires_at) THEN
    RAISE EXCEPTION 'a support session is not extended' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER user_sessions_keep_scope BEFORE UPDATE OF scope, expires_at ON "user_sessions"
  FOR EACH ROW EXECUTE FUNCTION user_sessions_keep_scope();

COMMIT;
