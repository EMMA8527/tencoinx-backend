import { Prisma, TransactionType } from '@prisma/client';
import type { ChainIndex } from '../wallets/chain-index';
import type {
  WalletProvider,
  WalletTransaction,
} from '../wallets/wallet-provider';
import { canonicalChain, canonicalTokenSymbol } from './chains';
import { CRYPTO_TX_STATUS, type CryptoTxStatus } from './crypto-wallet-lock';
import { balanceLineOnWalletChain } from './wallet-chain';
import type { WalletEvent } from './wallet-events';

/** A transaction whose status we know how to apply. */
export type KnownTransaction = WalletTransaction & { status: CryptoTxStatus };

export function hasKnownStatus(tx: WalletTransaction): tx is KnownTransaction {
  return tx.status !== 'unknown';
}

/**
 * The event the webhook would have delivered, built only from the company's API. The one builder for the webhook (B36) and
 * the reconciler, so they cannot disagree. Throws on a request error.
 *
 * A success carries the company's current balance (the transaction API has none), fetched here. When the balance list has
 * no line for the token yet (M4):
 * - a deposit is still final and must be recorded, or 12 hours of retries would lose it: the event comes back with
 *   `balance: null`, which leaves the stored balance as it is, and the caller refreshes the balance on its own
 *   (crypto-balance-refresh.ts). An under-stated balance until then is safe; nothing can be spent from it.
 * - a withdrawal is not: settling it releases its hold, so the stored balance must drop in the same transaction, or the
 *   customer could spend the amount twice. Null: the row stays pending and held, and the caller tries again later.
 * Pending and failed change no balance.
 *
 * `ownReference` is the reference a new withdrawal row would get. A deposit's is always the company's transaction id
 * (M6): OpenXSwitch's `refId` on an incoming transaction is the wallet's refId (the customer's walletRefId), shared by every deposit
 * to that wallet, so it can never identify one.
 *
 * M-2 / B88: the event is always about `where.walletChain`, the wallet's canonical slug: that is the chain the event and
 * its balance line are stored under, never the company's raw text. A balance line counts when its token is the
 * transaction's (any case) and its chain is the wallet's under the canonical identity, so a line spelled "BNB Smart
 * Chain" settles a "bsc" wallet, and (B2.3 F1) a line whose text names more than one chain settles none. Two such lines:
 * the newer wins. `where.queryChain` is the text the company is asked with. Throws on a balance request error (the caller
 * retries).
 *
 * B2.4 F-B: `index` is the caller's one list snapshot for the whole delivery (or reconciler item), the same one the
 * wallet was matched under, so the match and the balance line can never be judged under two lists. O(lines).
 */
export async function verifiedWalletEvent(
  provider: Pick<WalletProvider, 'tokenBalances'>,
  index: ChainIndex,
  tx: KnownTransaction,
  where: {
    walletId: string;
    walletChain: string;
    queryChain: string;
    ownReference: string;
  },
): Promise<WalletEvent | null> {
  let balance: Prisma.Decimal | null = null;
  let occurredAt = new Date();

  if (tx.status === CRYPTO_TX_STATUS.SUCCESS) {
    const lines = await provider.tokenBalances({
      walletId: where.walletId,
      token: tx.tokenSymbol,
      chain: where.queryChain,
    });
    const symbol = canonicalTokenSymbol(tx.tokenSymbol);
    let line: (typeof lines)[number] | null = null;
    for (const item of lines) {
      if (canonicalTokenSymbol(item.symbol) !== symbol) continue;
      if (!balanceLineOnWalletChain(index, where.walletChain, item.chain))
        continue;
      if (!line || item.updatedAt > line.updatedAt) line = item;
    }
    if (line) {
      balance = line.balance;
      // The balance belongs to this moment; saveBalance keeps a newer one already stored.
      occurredAt = line.updatedAt;
    } else if (tx.outgoing) {
      return null;
    }
  }

  return {
    providerId: tx.id,
    reference: tx.outgoing ? where.ownReference : tx.id,
    idempotencyKey: tx.idempotencyKey,
    type: tx.outgoing ? TransactionType.WITHDRAW : TransactionType.DEPOSIT,
    status: tx.status,
    amount: tx.amount,
    totalAmount: tx.totalAmount,
    totalFee: tx.totalFee,
    hash: tx.txHash,
    confirmation: tx.confirmation,
    confirmedAt: tx.confirmedAt,
    occurredAt,
    providerWalletId: where.walletId,
    token: {
      name: tx.tokenName ?? tx.tokenSymbol,
      symbol: tx.tokenSymbol,
      blockchain: canonicalChain(where.walletChain),
      contractAddress: tx.tokenAddress,
      isNative: tx.isNative,
      decimals: tx.decimals,
      balance,
    },
    details: {
      tokenTicker: tx.tokenTicker,
      protocol: tx.protocol,
      fromAddress: tx.fromAddress,
      toAddress: tx.toAddress,
      note: tx.note,
      environment: tx.environment,
      network: tx.network,
    },
    raw: tx.raw,
  };
}
