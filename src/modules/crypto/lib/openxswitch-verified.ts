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
 * the reconciler, so they cannot disagree. A success needs OpenXSwitch's current balance (the transaction API carries
 * none), fetched here: null when the balance list has no line for the token, and the caller tries again later. Pending
 * and failed change no balance. Throws on a request error.
 */
export async function walletEventFromApi(
  openXSwitch: Pick<OpenXSwitchLib, 'getWalletTokenBalances'>,
  tx: KnownApiTransaction,
  where: { walletId: string; blockchain: string; reference: string },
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
    if (!line) return null;
    balance = line.balance;
    // The balance belongs to this moment; saveBalance keeps a newer one already stored.
    occurredAt = line.updatedAt;
  }

  return {
    providerId: tx.id,
    reference: tx.refId ?? where.reference,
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
