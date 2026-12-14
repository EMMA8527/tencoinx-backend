-- The admin's customer search by name (text anywhere in it). Alone in its file and CONCURRENTLY, so sign-ups are not blocked
-- while it is built. If it fails halfway: DROP INDEX "users_full_name_trgm_idx"; mark it rolled back; deploy again.
CREATE INDEX CONCURRENTLY "users_full_name_trgm_idx" ON "users" USING GIN ("full_name" gin_trgm_ops);
