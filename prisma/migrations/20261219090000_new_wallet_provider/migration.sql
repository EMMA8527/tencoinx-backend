-- Which wallet company a customer's next new wallet is made at (D-036). Existing wallets are not touched by it.
--
-- Existing row: the settings row gets OPENXSWITCH, what every wallet is made at today. NOT NULL with a constant default,
-- so nothing is rewritten, and the backend before this one ignores the column.
--
-- Going back: deploy the version before this one. The column can stay, or ALTER TABLE ... DROP COLUMN it.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "platform_settings" ADD COLUMN     "new_wallet_provider" "WalletProviderId" NOT NULL DEFAULT 'OPENXSWITCH';
