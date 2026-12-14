-- Two ways for staff to close a deposit that can never be credited (B328, B329): one new value in each of two enums.
--
-- Existing rows: none is changed, and none has the value. In a file of its own, because a new enum value cannot be relied on in
-- the transaction that adds it. IF NOT EXISTS, so it can run again if it stops halfway.
--
-- Going back: the version of the backend before this one cannot read a row that has the value, so first look for them:
--   SELECT id FROM unmatched_deposits WHERE status::text = 'CLOSED_BY_STAFF'
--   UNION ALL SELECT id FROM missing_wallet_deposits WHERE status::text = 'CLOSED_BY_STAFF';
-- The values stay: Postgres cannot take one away, and nothing uses them then.
ALTER TYPE "MissingDepositStatus" ADD VALUE IF NOT EXISTS 'CLOSED_BY_STAFF';
ALTER TYPE "UnmatchedDepositStatus" ADD VALUE IF NOT EXISTS 'CLOSED_BY_STAFF';
