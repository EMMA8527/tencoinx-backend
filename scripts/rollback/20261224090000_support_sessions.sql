-- Undoes migration 20261224090000_support_sessions. Run it before the version before it serves requests: that version knows no
-- scope, and would take a support-only session for a full one once the freeze is lifted. So those sessions end here first.
-- The version that has the column cannot sign anybody in once it is gone: stop it first.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE user_sessions IN ACCESS EXCLUSIVE MODE;
UPDATE user_sessions SET status = 'REVOKED' WHERE scope = 'SUPPORT' AND status <> 'REVOKED';
DROP TRIGGER user_sessions_keep_scope ON user_sessions;
DROP FUNCTION user_sessions_keep_scope();
ALTER TABLE user_sessions DROP COLUMN scope;
DROP TYPE "SessionScope";
ALTER TABLE support_messages DROP COLUMN emailed_at;
DELETE FROM _prisma_migrations WHERE migration_name = '20261224090000_support_sessions';
COMMIT;
