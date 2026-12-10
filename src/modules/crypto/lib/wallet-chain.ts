import type {
  ChainComparison,
  OpenXSwitchChains,
} from '../../../services/openxswitch/openxswitch-chains';
import { canonicalChain } from './chains';

export type ChainDirectory = Pick<OpenXSwitchChains, 'compare'>;

/**
 * B81: whether an OpenXSwitch event's chain is the chain a wallet is stored under. The same text (up to case and
 * surrounding spaces) is the same chain without asking anything; otherwise both are compared under the canonical identity
 * (OpenXSwitch's slug, from its cached chain list), so a display name and a slug for one chain agree. Throws when the
 * list is needed and unavailable (the caller retries rather than guess). O(1) after the list is cached.
 */
export async function compareWalletChain(
  chains: ChainDirectory,
  walletChain: string,
  eventChain: string,
): Promise<ChainComparison> {
  if (canonicalChain(walletChain) === canonicalChain(eventChain)) return 'same';
  return chains.compare(walletChain, eventChain);
}

/**
 * The one wallet among `candidates` (the rows sharing a provider wallet id; OpenXSwitch gives a customer one EVM address
 * for every EVM chain) whose chain is `eventChain`; null when none is, or more than one is, so the caller flags it rather
 * than guessing. An exact text match settles it without the chain list. O(candidates).
 */
export async function walletForChain<W extends { chain: string }>(
  chains: ChainDirectory,
  candidates: readonly W[],
  eventChain: string,
): Promise<W | null> {
  const wanted = canonicalChain(eventChain);
  const exact = candidates.filter(
    (wallet) => canonicalChain(wallet.chain) === wanted,
  );
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const same: W[] = [];
  for (const wallet of candidates) {
    if ((await chains.compare(wallet.chain, eventChain)) === 'same') {
      same.push(wallet);
    }
  }
  return same.length === 1 ? same[0] : null;
}
