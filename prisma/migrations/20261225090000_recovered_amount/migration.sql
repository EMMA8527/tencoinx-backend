-- What was taken back of a withdrawal we refunded and the bank then paid (B318, D-040; docs-admin-design.md, section 9).
--
-- Existing rows: each gets 0, from a constant default, so the table is not rewritten. The version of the backend before this
-- one ignores the column, and may run beside it: it can neither take anything back nor, with the CHECK, reopen such a row.
--
-- Locks: ACCESS EXCLUSIVE on fiat_transactions for a moment. The CHECK is added NOT VALID, so it holds for every write from
-- now on without reading the table; the next migration reads it under a lock that stops nobody. BEGIN is written out because
-- Prisma does not promise one transaction for a file: if anything fails, such as a lock that cannot be had in 5 seconds,
-- nothing is kept. Then run `prisma migrate resolve --rolled-back 20261225090000_recovered_amount`, and deploy again.
--
-- Going back: deploy the version before this one and leave the column. scripts/rollback/20261225090000_recovered_amount.sql
-- removes it, and refuses once anything was taken back.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "fiat_transactions" ADD COLUMN "recovered_amount" DECIMAL(20,2) NOT NULL DEFAULT 0;

-- Part of the total on a withdrawal that failed, or all of it on one that completed after all. What the row did to the wallet
-- can then always be read from its status and this column.
ALTER TABLE "fiat_transactions" ADD CONSTRAINT "fiat_transactions_recovered_amount_check" CHECK (
  "recovered_amount" = 0 OR (
    "recovered_amount" > 0 AND "type" = 'WITHDRAW' AND (
      ("status" = 'FAILED' AND "recovered_amount" < "total_amount")
      OR ("status" = 'COMPLETED' AND "recovered_amount" = "total_amount")))) NOT VALID;

COMMIT;
