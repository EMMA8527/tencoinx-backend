import { Prisma, TransactionType } from '@prisma/client';
import {
  parseApiTokenBalances,
  type ApiTransaction,
} from '../../reconciliation/openxswitch-transaction';
import { CRYPTO_TX_STATUS, type CryptoTxStatus } from './crypto-wallet-lock';
import type { WalletEvent } from './openxswitch-webhook';
import type { OpenXSwitchLib } from './openxswitchlib';

/** An API transaction whose status we know how to apply. */
export type KnownApiTransaction = ApiTransaction & { status: CryptoTxStatus };

export function isKnownApiTransaction(
  tx: ApiTransaction,
): tx is KnownApiTransaction {
  return tx.status !== 'unknown';
}

/**
 * The event the webhook would have delivered, built only from OpenXSwitch's API. The one builder for the webhook (B36) and
 * the reconciler, so they cannot disagree. Throws on a request error.
 *
 * A success carries OpenXSwitch's current balance (the transaction API has none), fetched here. When the balance list has
 * no line for the token yet (M4):
 * - a deposit is still final and must be recorded, or 12 hours of retries would lose it: the event comes back with
 *   `balance: null`, which leaves the stored balance as it is, and the caller refreshes the balance on its own
 *   (crypto-balance-refresh.ts). An under-stated balance until then is safe; nothing can be spent from it.
 * - a withdrawal is not: settling it releases its hold, so the stored balance must drop in the same transaction, or the
 *   customer could spend the amount twice. Null: the row stays pending and held, and the caller tries again later.
 * Pending and failed change no balance.
 *
 * `ownReference` is the reference a new withdrawal row would get. A deposit's is always OpenXSwitch's transaction id
 * (M6): `refId` on an incoming transaction is the wallet's refId (the customer's walletRefId), shared by every deposit
 * to that wallet, so it can never identify one.
 */
export async function walletEventFromApi(
  openXSwitch: Pick<OpenXSwitchLib, 'getWalletTokenBalances'>,
  tx: KnownApiTransaction,
  where: { walletId: string; blockchain: string; ownReference: string },
): Promise<WalletEvent | null> {
  let balance: Prisma.Decimal | null = null;
  let occurredAt = new Date();

  if (tx.status === CRYPTO_TX_STATUS.SUCCESS) {
    const lines = parseApiTokenBalances(
      await openXSwitch.getWalletTokenBalances({
        walletId: where.walletId,
        token: tx.tokenSymbol,
        blockchain: where.blockchain,
      }),
    );
    const line = lines.find(
      (item) =>
        item.symbol.toUpperCase() === tx.tokenSymbol.toUpperCase() &&
        item.blockchain.toUpperCase() === where.blockchain.toUpperCase(),
    );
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
      blockchain: where.blockchain,
      contractAddress: tx.tokenAddress,
      isNative: tx.isNative,
      decimals: tx.decimals,
      balance,
    },
    params: tx.raw,
  };
}
