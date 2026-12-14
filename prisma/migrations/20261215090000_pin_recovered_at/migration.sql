-- The 12-hour withdrawal hold after a forgotten PIN is reset (D-030). pin_reset_at cannot say it: an ordinary PIN change
-- writes it too. Additive and nullable with no default, so no row is rewritten; null means no hold.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "pin_recovered_at" TIMESTAMPTZ;
