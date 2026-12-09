import { Prisma } from '@prisma/client';

/**
 * Holds one crypto wallet until the transaction ends. Withdrawals and OpenXSwitch events for the same wallet run one at a
 * time, so a balance check always sees every withdrawal recorded before it.
 */
export async function lockCryptoWallet(
  tx: Prisma.TransactionClient,
  cryptoWalletId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM crypto_wallets WHERE id = ${cryptoWalletId}::uuid FOR UPDATE`;
}

/** The only values written to CryptoTransaction.status. */
export const CRYPTO_TX_STATUS = {
  PENDING: 'pending',
  SUCCESS: 'success',
  FAILED: 'failed',
} as const;

export type CryptoTxStatus =
  (typeof CRYPTO_TX_STATUS)[keyof typeof CRYPTO_TX_STATUS];
