-- Undoes 20261218090000_wallet_provider. Rehearsed on a copy on 2026-12-14. Only while OPENXSWITCH is the only company and
-- nobody has two wallets on one chain. Deploy the backend from before that migration first.
BEGIN;
CREATE UNIQUE INDEX "crypto_wallets_user_id_chain_key" ON "crypto_wallets"("user_id", "chain");
CREATE INDEX "crypto_wallets_wallet_id_idx" ON "crypto_wallets"("wallet_id");
CREATE UNIQUE INDEX "crypto_transactions_provider_transaction_id_key" ON "crypto_transactions"("provider_transaction_id");
ALTER TABLE "crypto_transactions" ADD CONSTRAINT "crypto_transactions_crypto_wallet_id_fkey" FOREIGN KEY ("crypto_wallet_id") REFERENCES "crypto_wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "crypto_transactions" DROP CONSTRAINT "crypto_transactions_crypto_wallet_id_provider_fkey";
DROP TRIGGER "crypto_wallets_provider_immutable" ON "crypto_wallets";
DROP FUNCTION "refuse_wallet_provider_change"();
DROP INDEX "crypto_wallets_user_id_chain_idx";
ALTER TABLE "crypto_transactions" DROP COLUMN "provider";
ALTER TABLE "crypto_wallets" DROP COLUMN "provider", DROP COLUMN "status";
DROP TYPE "WalletProviderId"; DROP TYPE "CryptoWalletStatus";
COMMIT;
