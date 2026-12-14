-- A wallet and its transactions name the company that holds them (D-036), so that customers can be moved to a second
-- company while their OpenXSwitch wallets go on receiving.
--
-- Existing rows: every wallet becomes an ACTIVE OpenXSwitch wallet and every crypto transaction an OpenXSwitch one, which
-- is what they all are. The new columns are NOT NULL with a constant default, so no row is rewritten, and the version of
-- the backend before this one goes on working against this schema: it never names the new columns.
--
-- Each new unique index is built before the one it replaces is dropped. The whole file is one transaction. If a lock
-- cannot be had in 5 seconds, or two wallets share one provider wallet and chain, it rolls back with nothing changed: run
-- `prisma migrate resolve --rolled-back 20261218090000_wallet_provider`, then deploy again.
--
-- Going back, while OpenXSwitch is the only company and nobody has a second wallet on a chain: deploy the version before
-- this one and leave the schema. To undo the schema too, recreate the unique indexes crypto_wallets_user_id_chain_key
-- (user_id, chain) and crypto_transactions_provider_transaction_id_key (provider_transaction_id), the index
-- crypto_wallets_wallet_id_idx (wallet_id) and the foreign key crypto_transactions_crypto_wallet_id_fkey, then drop the
-- trigger, its function, the three columns and the two types.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "WalletProviderId" AS ENUM ('OPENXSWITCH');

-- CreateEnum
CREATE TYPE "CryptoWalletStatus" AS ENUM ('ACTIVE', 'RECEIVE_ONLY');

-- AlterTable
ALTER TABLE "crypto_wallets" ADD COLUMN     "provider" "WalletProviderId" NOT NULL DEFAULT 'OPENXSWITCH',
ADD COLUMN     "status" "CryptoWalletStatus" NOT NULL DEFAULT 'ACTIVE';

-- AlterTable
ALTER TABLE "crypto_transactions" ADD COLUMN     "provider" "WalletProviderId" NOT NULL DEFAULT 'OPENXSWITCH';

-- One ACTIVE wallet per customer and chain (B74). Not in schema.prisma, which cannot say WHERE.
CREATE UNIQUE INDEX "crypto_wallets_active_user_id_chain_key" ON "crypto_wallets" ("user_id", "chain") WHERE "status" = 'ACTIVE';

-- DropIndex
DROP INDEX "crypto_wallets_user_id_chain_key";

-- CreateIndex
CREATE INDEX "crypto_wallets_user_id_chain_idx" ON "crypto_wallets"("user_id", "chain");

-- CreateIndex: a company's wallet is one row per chain, so a deposit to it can never belong to two customers.
CREATE UNIQUE INDEX "crypto_wallets_provider_wallet_id_chain_key" ON "crypto_wallets"("provider", "wallet_id", "chain");

-- DropIndex
DROP INDEX "crypto_wallets_wallet_id_idx";

-- CreateIndex: two companies may use the same transaction id.
CREATE UNIQUE INDEX "crypto_transactions_provider_provider_transaction_id_key" ON "crypto_transactions"("provider", "provider_transaction_id");

-- DropIndex
DROP INDEX "crypto_transactions_provider_transaction_id_key";

-- CreateIndex: what the foreign key below refers to.
CREATE UNIQUE INDEX "crypto_wallets_id_provider_key" ON "crypto_wallets"("id", "provider");

-- AddForeignKey: a transaction's company is its wallet's.
ALTER TABLE "crypto_transactions" ADD CONSTRAINT "crypto_transactions_crypto_wallet_id_provider_fkey" FOREIGN KEY ("crypto_wallet_id", "provider") REFERENCES "crypto_wallets"("id", "provider") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- DropForeignKey
ALTER TABLE "crypto_transactions" DROP CONSTRAINT "crypto_transactions_crypto_wallet_id_fkey";

-- A wallet belongs to its company for life: pointed at another one, we would ask a stranger about the customer's coins.
CREATE FUNCTION "refuse_wallet_provider_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'crypto_wallets.provider never changes' USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER "crypto_wallets_provider_immutable" BEFORE UPDATE ON "crypto_wallets"
  FOR EACH ROW WHEN (OLD."provider" IS DISTINCT FROM NEW."provider") EXECUTE FUNCTION "refuse_wallet_provider_change"();
