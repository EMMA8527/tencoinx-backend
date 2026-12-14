-- Undoes migration 20261222090000_wallet_deposit_check, after deploying the version before it. Refuses while a deposit the
-- check found is still not settled.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM missing_wallet_deposits WHERE status IN ('OPEN', 'NEEDS_REVIEW')) THEN
    RAISE EXCEPTION 'missing_wallet_deposits still has deposits that are not settled';
  END IF;
END $$;
DROP TABLE missing_wallet_deposits;
DROP TABLE wallet_deposit_scans;
DROP TYPE "MissingDepositStatus";
DELETE FROM _prisma_migrations WHERE migration_name = '20261222090000_wallet_deposit_check';
COMMIT;
