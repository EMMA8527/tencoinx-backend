import { isUUID } from 'class-validator';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  parseApiTokenBalances,
  type ApiTokenBalance,
} from '../../reconciliation/openxswitch-transaction';
import { canonicalTokenSymbol } from './chains';
import { lockCryptoWallet } from './crypto-wallet-lock';
import { saveTokenBalance } from './openxswitch-webhook';
import type { OpenXSwitchLib } from './openxswitchlib';
import { lookupStoredChain } from '../../../services/openxswitch/openxswitch-chains';
import { balanceLineOnWalletChain, type ChainDirectory } from './wallet-chain';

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
 * (saveTokenBalance keeps a newer balance already stored). M-2 / B88: the line is the token's on the wallet's chain under
 * the canonical identity (a line spelled by display name counts; B2.3 F1: one whose text names more than one chain does
 * not), and it is stored under the wallet's slug. OpenXSwitch is asked with the slug as its own list spells it when the
 * list has it (B2.4 F-A: found among the listed slugs, lookupStoredChain, so a display name never redirects it). One list snapshot and one provider call, O(lines) to find the line. Throws when the chain list is needed
 * and unavailable (the queue retries).
 */
export async function refreshDepositBalance(
  deps: {
    prisma: PrismaService;
    openXSwitch: Pick<OpenXSwitchLib, 'getWalletTokenBalances'>;
    chains: Pick<ChainDirectory, 'snapshot'>;
  },
  cryptoTransactionId: string,
): Promise<BalanceRefreshOutcome> {
  const { prisma, openXSwitch, chains } = deps;
  const deposit = await prisma.cryptoTransaction.findUnique({
    where: { id: cryptoTransactionId },
    include: { cryptoWallet: true },
  });
  if (!deposit) return 'deposit-gone';
  const wallet = deposit.cryptoWallet;

  const index = await chains.snapshot();
  const listed = lookupStoredChain(index, wallet.chain);
  const symbol = canonicalTokenSymbol(deposit.tokenSymbol);
  let line: ApiTokenBalance | null = null;
  for (const item of parseApiTokenBalances(
    await openXSwitch.getWalletTokenBalances({
      walletId: wallet.walletId,
      token: deposit.tokenSymbol,
      blockchain: listed.kind === 'found' ? listed.chain.slug : wallet.chain,
    }),
  )) {
    if (canonicalTokenSymbol(item.symbol) !== symbol) continue;
    if (!balanceLineOnWalletChain(index, wallet.chain, item.blockchain))
      continue;
    if (!line || item.updatedAt > line.updatedAt) line = item;
  }
  if (!line) {
    throw new BalanceNotListedYet(
      `OpenXSwitch lists no ${deposit.tokenSymbol} balance on ${wallet.chain} for deposit ${deposit.id} yet`,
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
