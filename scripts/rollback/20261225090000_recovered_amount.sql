-- Undoes migrations 20261225090000_recovered_amount and 20261225090100_recovered_amount_checked, after deploying the version
-- before them. Refuses once money was taken back: the column is then the record of it, and the version before reads a
-- withdrawal taken back in part as one that moved nothing.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE fiat_transactions IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM fiat_transactions WHERE recovered_amount <> 0) THEN
    RAISE EXCEPTION 'money was taken back from a wallet: leave the column';
  END IF;
END $$;
ALTER TABLE fiat_transactions DROP COLUMN recovered_amount;
DELETE FROM _prisma_migrations
WHERE migration_name IN ('20261225090000_recovered_amount', '20261225090100_recovered_amount_checked');
COMMIT;
