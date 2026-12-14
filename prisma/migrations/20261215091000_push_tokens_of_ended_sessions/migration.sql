-- A push token now means "send here" until the customer ends it: pushes no longer need a live session, and signing out
-- clears the token. Tokens left by sessions that ended before this would start receiving again, so every token the old
-- rule (a live session on the device) would not send to is cleared. The app registers again at its next launch.
-- Data only, idempotent; nothing but push registrations is touched.
UPDATE "user_devices" d
SET "push_token" = NULL, "push_token_updated_at" = now()
WHERE d."push_token" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "user_sessions" s
    WHERE s."device_id" = d."id" AND s."status" = 'ACTIVE' AND s."expires_at" > now()
  );
