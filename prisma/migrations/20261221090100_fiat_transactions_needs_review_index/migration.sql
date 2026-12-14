-- The review queue (B311): the few rows of fiat_transactions that wait for a person, oldest first. Partial, so the many other
-- rows cost it nothing. Alone in its file because CONCURRENTLY cannot run in a transaction; it blocks no write while it is
-- built. If it fails halfway: DROP INDEX "fiat_transactions_needs_review_idx"; mark it rolled back; deploy again. To undo: the same DROP.
CREATE INDEX CONCURRENTLY "fiat_transactions_needs_review_idx" ON "fiat_transactions" ("created_at", "id") WHERE "needs_review";
