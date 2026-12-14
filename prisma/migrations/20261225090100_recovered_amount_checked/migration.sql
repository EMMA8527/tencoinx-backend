-- The CHECK of 20261225090000_recovered_amount for the rows from before it. Reads fiat_transactions once, beside reads and
-- writes (SHARE UPDATE EXCLUSIVE). It cannot fail: they all have 0. Stopped halfway, it has done nothing: run
-- `prisma migrate resolve --rolled-back 20261225090100_recovered_amount_checked`, and deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "fiat_transactions" VALIDATE CONSTRAINT "fiat_transactions_recovered_amount_check";
COMMIT;
