import { isUUID } from 'class-validator';
import type { PrismaService } from '../../../prisma/prisma.service';
import { parseApiTokenBalances } from '../../reconciliation/openxswitch-transaction';
import { lockCryptoWallet } from './crypto-wallet-lock';
import { saveTokenBalance } from './openxswitch-webhook';
import type { OpenXSwitchLib } from './openxswitchlib';

/**
 * M4: a successful deposit recorded while OpenXSwitch's balance list had no line for its token. The webhook answers 200
 * and leaves the stored balance as it was; this fetches the balance again, outside the request, until the line appears.
 *
 * The job names the deposit only (an id: nothing personal in Redis). Its wallet and token come from our own row, which
 * was built from OpenXSwitch's API, and the balance from GET /v2/wallets/balances: never from a webhook body.
 */
export type DepositBalanceRefreshJob = { cryptoTransactionId: string };

export function parseDepositBalanceRefreshJob(
  data: unknown,
): DepositBalanceRefreshJob {
  const id =
    data && typeof data === 'object' && 'cryptoTransactionId' in data
      ? data.cryptoTransactionId
      : undefined;
  if (typeof id !== 'string' || !isUUID(id)) {
    throw new Error('Invalid balance refresh job: cryptoTransactionId');
  }
  return { cryptoTransactionId: id };
}

/** Thrown while OpenXSwitch still lists no balance for the token, so the queue retries with backoff. */
export class BalanceNotListedYet extends Error {}

export type BalanceRefreshOutcome = 'saved' | 'newer-kept' | 'deposit-gone';

/**
 * Fetches the deposit's token balance and stores it under the wallet lock, the same write the webhook makes
 * (saveTokenBalance keeps a newer balance already stored). One provider call and O(lines) to find the token's line.
 */
export async function refreshDepositBalance(
  deps: {
    prisma: PrismaService;
    openXSwitch: Pick<OpenXSwitchLib, 'getWalletTokenBalances'>;
  },
  cryptoTransactionId: string,
): Promise<BalanceRefreshOutcome> {
  const { prisma, openXSwitch } = deps;
  const deposit = await prisma.cryptoTransaction.findUnique({
    where: { id: cryptoTransactionId },
    include: { cryptoWallet: true },
  });
  if (!deposit) return 'deposit-gone';
  const wallet = deposit.cryptoWallet;

  const symbol = deposit.tokenSymbol.toUpperCase();
  const blockchain = deposit.blockchain.toUpperCase();
  const line = parseApiTokenBalances(
    await openXSwitch.getWalletTokenBalances({
      walletId: wallet.walletId,
      token: deposit.tokenSymbol,
      blockchain: deposit.blockchain,
    }),
  ).find(
    (item) =>
      item.symbol.toUpperCase() === symbol &&
      item.blockchain.toUpperCase() === blockchain,
  );
  if (!line) {
    throw new BalanceNotListedYet(
      `OpenXSwitch lists no ${deposit.tokenSymbol} balance on ${deposit.blockchain} for deposit ${deposit.id} yet`,
    );
  }

  const saved = await prisma.$transaction(async (tx) => {
    await lockCryptoWallet(tx, wallet.id);
    return saveTokenBalance(tx, wallet, {
      token: {
        name: deposit.tokenName,
        symbol: deposit.tokenSymbol,
        blockchain: deposit.blockchain,
        contractAddress: deposit.contractAddress,
        isNative: deposit.isNative ?? false,
        decimals: deposit.decimals ?? 0,
      },
      balance: line.balance,
      occurredAt: line.updatedAt,
    });
  });
  return saved ? 'saved' : 'newer-kept';
}
