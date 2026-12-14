import { isUUID } from 'class-validator';
import type { PrismaService } from '../../../prisma/prisma.service';
import { companyChain } from '../wallets/chain-index';
import type { TokenBalance } from '../wallets/wallet-provider';
import type { WalletProviders } from '../wallets/wallet-providers.service';
import { canonicalTokenSymbol } from './chains';
import { lockCryptoWallet } from './crypto-wallet-lock';
import { balanceLineOnWalletChain } from './wallet-chain';
import { saveTokenBalance } from './wallet-events';

/**
 * M4: a successful deposit recorded while the company's balance list had no line for its token. The webhook answers 200
 * and leaves the stored balance as it was; this fetches the balance again, outside the request, until the line appears.
 *
 * The job names the deposit only (an id: nothing personal in Redis). Its wallet and token come from our own row, which
 * was built from its API, and the balance from its API too: never from a webhook body.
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

/** Thrown while the company still lists no balance for the token, so the queue retries with backoff. */
export class BalanceNotListedYet extends Error {}

export type BalanceRefreshOutcome = 'saved' | 'newer-kept' | 'deposit-gone';

/**
 * Fetches the deposit's token balance and stores it under the wallet lock, the same write the webhook makes
 * (saveTokenBalance keeps a newer balance already stored). M-2 / B88: the line is the token's on the wallet's chain under
 * the canonical identity (a line spelled by display name counts; B2.3 F1: one whose text names more than one chain does
 * not), and it is stored under the wallet's slug. The wallet's own company is asked, with the chain as
 * its list spells it (companyChain; B2.4 F-A: a display name never redirects it). One list snapshot and one provider call, O(lines) to find the line. Throws when the chain list is needed
 * and unavailable (the queue retries).
 */
export async function refreshDepositBalance(
  deps: {
    prisma: PrismaService;
    providers: Pick<WalletProviders, 'require'>;
  },
  cryptoTransactionId: string,
): Promise<BalanceRefreshOutcome> {
  const { prisma, providers } = deps;
  const deposit = await prisma.cryptoTransaction.findUnique({
    where: { id: cryptoTransactionId },
    include: { cryptoWallet: true },
  });
  if (!deposit) return 'deposit-gone';
  const wallet = deposit.cryptoWallet;

  const provider = providers.require(wallet.provider);
  const index = await provider.chains.snapshot();
  const symbol = canonicalTokenSymbol(deposit.tokenSymbol);
  let line: TokenBalance | null = null;
  for (const item of await provider.tokenBalances({
    walletId: wallet.walletId,
    token: deposit.tokenSymbol,
    chain: companyChain(index, wallet.chain),
  })) {
    if (canonicalTokenSymbol(item.symbol) !== symbol) continue;
    if (!balanceLineOnWalletChain(index, wallet.chain, item.chain)) continue;
    if (!line || item.updatedAt > line.updatedAt) line = item;
  }
  if (!line) {
    throw new BalanceNotListedYet(
      `${provider.name} lists no ${deposit.tokenSymbol} balance on ${wallet.chain} for deposit ${deposit.id} yet`,
    );
  }
  const found = line;

  const saved = await prisma.$transaction(async (tx) => {
    await lockCryptoWallet(tx, wallet.id);
    return saveTokenBalance(tx, wallet, {
      token: {
        name: deposit.tokenName,
        symbol: deposit.tokenSymbol,
        blockchain: wallet.chain,
        contractAddress: deposit.contractAddress,
        isNative: deposit.isNative ?? false,
        decimals: deposit.decimals ?? 0,
      },
      balance: found.balance,
      occurredAt: found.updatedAt,
    });
  });
  return saved ? 'saved' : 'newer-kept';
}
