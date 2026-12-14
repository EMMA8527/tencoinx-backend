import { CryptoWalletStatus, type CryptoWallet, Prisma } from '@prisma/client';
import { canonicalChain } from './chains';

/**
 * The customer's wallet on a chain: the one whose address they are given and whose coins they can send. The only way to
 * find a wallet by customer and chain. A customer moved to another wallet company has older wallets there too, which only
 * receive (CryptoWalletStatus), and a withdrawal from one of those would leave from the wrong place.
 *
 * At most one exists: the partial unique index crypto_wallets_active_user_id_chain_key. O(1).
 */
export function findActiveWallet(
  db: Pick<Prisma.TransactionClient, 'cryptoWallet'>,
  userId: string,
  chain: string,
): Promise<CryptoWallet | null> {
  return db.cryptoWallet.findFirst({
    where: {
      userId,
      chain: canonicalChain(chain),
      status: CryptoWalletStatus.ACTIVE,
    },
  });
}
