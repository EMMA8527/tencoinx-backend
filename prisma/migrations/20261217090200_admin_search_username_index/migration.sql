-- The admin's customer search by username (text anywhere in it). Alone in its file and CONCURRENTLY, so sign-ups are not blocked
-- while it is built. If it fails halfway: DROP INDEX "users_username_trgm_idx"; mark it rolled back; deploy again.
CREATE INDEX CONCURRENTLY "users_username_trgm_idx" ON "users" USING GIN ("username" gin_trgm_ops);
