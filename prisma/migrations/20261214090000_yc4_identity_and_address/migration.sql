-- YC4 (B92, B226): ID numbers encrypted at rest, the country of the verified ID, and a declared address.
--
-- Its own migration, not an edit of the init one (D-001): a database that already ran the init migration would silently
-- never get these columns. Expand only: every column is nullable, nothing is dropped or rewritten, and no row is scanned
-- for a default. Existing plain numbers stay readable until scripts/encrypt-identity-numbers.js moves them.

-- AlterTable
ALTER TABLE "user_profiles" ADD COLUMN     "address_declared_at" TIMESTAMPTZ,
ADD COLUMN     "bvn_number_enc" TEXT,
ADD COLUMN     "identity_country" TEXT,
ADD COLUMN     "identity_number_enc" TEXT,
-- COLLATE "C": the hash starts with its key's id, and finding hashes of another key is a range read on the unique index
-- below, which needs byte order (identity-vault.service.ts).
ADD COLUMN     "identity_number_hash" TEXT COLLATE "C",
ADD COLUMN     "nin_number_enc" TEXT;

-- Written by hand (B86, B92): one ID verifies one account, now by the keyed hash of type and number.
-- user_profiles_verified_identity_key, on the plain columns, stays until they go.
CREATE UNIQUE INDEX "user_profiles_verified_identity_hash_key" ON "user_profiles" ("identity_number_hash") WHERE "identity_verified";

-- Written by hand (B92): finds the rows that still hold a plain number, for the backfill and for the check every approval
-- makes. Empty once the backfill is done.
CREATE INDEX "user_profiles_plain_identity_idx" ON "user_profiles" ("id") WHERE "identity_number" IS NOT NULL OR "nin_number" IS NOT NULL OR "bvn_number" IS NOT NULL;

-- Written by hand (B92): an encrypted ID number always comes with its hash, so uniqueness always sees it, and a number is
-- stored in one form only. True for every existing row: the new columns are null.
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_identity_sealed_check" CHECK (
  ("identity_number_enc" IS NULL) = ("identity_number_hash" IS NULL)
  AND ("identity_number" IS NULL OR "identity_number_enc" IS NULL)
  AND ("nin_number" IS NULL OR "nin_number_enc" IS NULL)
  AND ("bvn_number" IS NULL OR "bvn_number_enc" IS NULL)
);

-- Written by hand (B226).
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_identity_country_check" CHECK ("identity_country" ~ '^[A-Z]{2}$');

-- Written by hand (YC4): a declared address is an address.
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_address_declared_check" CHECK ("address_declared_at" IS NULL OR "address" IS NOT NULL);

-- Written by hand (B92, B86): from here on no ID number is written in plain text, by any version of the app. A server still
-- running the previous release does not know the hash: without this it could verify, in plain text, an ID that a new server
-- has just verified for somebody else. Its approval fails instead and is taken by a new server when Dojah reports again.
-- Other updates of a row that holds a plain number pass, and so does clearing one.
CREATE FUNCTION "refuse_plain_identity_number"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."identity_number" IS NOT NULL AND (TG_OP = 'INSERT' OR NEW."identity_number" IS DISTINCT FROM OLD."identity_number"))
    OR (NEW."nin_number" IS NOT NULL AND (TG_OP = 'INSERT' OR NEW."nin_number" IS DISTINCT FROM OLD."nin_number"))
    OR (NEW."bvn_number" IS NOT NULL AND (TG_OP = 'INSERT' OR NEW."bvn_number" IS DISTINCT FROM OLD."bvn_number"))
  THEN
    RAISE EXCEPTION 'user_profiles: an ID number is stored encrypted, never in plain text (B92)' USING ERRCODE = 'check_violation';
  END IF;
  -- Nor may a row that already holds a plain number become verified by its flag alone: nothing would have hashed it.
  IF TG_OP = 'UPDATE' AND NEW."identity_verified" AND NOT OLD."identity_verified" AND NEW."identity_number" IS NOT NULL THEN
    RAISE EXCEPTION 'user_profiles: an identity is verified with its number encrypted (B92)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "user_profiles_no_plain_identity_number"
  BEFORE INSERT OR UPDATE OF "identity_number", "nin_number", "bvn_number", "identity_verified" ON "user_profiles"
  FOR EACH ROW EXECUTE FUNCTION "refuse_plain_identity_number"();
