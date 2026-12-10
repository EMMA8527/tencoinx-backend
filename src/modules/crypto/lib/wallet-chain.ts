import type {
  ChainComparison,
  OpenXSwitchChains,
} from '../../../services/openxswitch/openxswitch-chains';
import { canonicalChain } from './chains';

export type ChainDirectory = Pick<
  OpenXSwitchChains,
  'compare' | 'resolve' | 'requestRefresh'
>;

/**
 * B81: whether an OpenXSwitch chain text is the chain a wallet is stored under. The same text (up to case and surrounding
 * spaces) is the same chain without asking anything; otherwise both are compared under the canonical identity
 * (OpenXSwitch's slug, from its cached chain list), so a display name and a slug for one chain agree. Throws when the
 * list is needed and unavailable (the caller retries rather than guess). O(1) after the list is cached.
 */
export async function compareWalletChain(
  chains: Pick<ChainDirectory, 'compare'>,
  walletChain: string,
  eventChain: string,
): Promise<ChainComparison> {
  if (canonicalChain(walletChain) === canonicalChain(eventChain)) return 'same';
  return chains.compare(walletChain, eventChain);
}

/**
 * Which of the wallets sharing one provider wallet id an OpenXSwitch event belongs to (M-1).
 * - `matched`: exactly one wallet is on the event's chain.
 * - `unknown`: the event's chain text is not in the list (or the wallets' are not), so no wallet can be vouched for or
 *   ruled out. A fresher list may settle it: the caller asks for one and answers retry-later.
 * - `different`: the text resolves, and to a chain none of the wallets is on. A list refresh will not change that.
 * - `ambiguous`: more than one wallet answers to it, or the text names more than one chain (L-3).
 * Only `matched` may be applied. Answering anything else never picks a wallet.
 */
export type WalletMatch<W> =
  | { kind: 'matched'; wallet: W }
  | { kind: 'unknown' }
  | { kind: 'different' }
  | { kind: 'ambiguous' };

/**
 * Matches an event's chain against `candidates` (the rows sharing a provider wallet id; OpenXSwitch gives a customer one
 * EVM address for every EVM chain). An exact text match settles it without the chain list; otherwise each candidate is
 * compared under the canonical identity. Throws when the list is needed and unavailable. O(candidates), one list load.
 */
export async function walletForChain<W extends { chain: string }>(
  chains: Pick<ChainDirectory, 'compare'>,
  candidates: readonly W[],
  eventChain: string,
): Promise<WalletMatch<W>> {
  const wanted = canonicalChain(eventChain);
  const exact = candidates.filter(
    (wallet) => canonicalChain(wallet.chain) === wanted,
  );
  if (exact.length === 1) return { kind: 'matched', wallet: exact[0] };
  if (exact.length > 1) return { kind: 'ambiguous' };

  const same: W[] = [];
  let sawUnknown = false;
  let sawAmbiguous = false;
  for (const wallet of candidates) {
    const comparison = await chains.compare(wallet.chain, eventChain);
    switch (comparison) {
      case 'same':
        same.push(wallet);
        break;
      case 'unknown':
        sawUnknown = true;
        break;
      case 'ambiguous':
        sawAmbiguous = true;
        break;
      case 'different':
        break;
      default: {
        const unreachable: never = comparison;
        throw new Error(`Unhandled chain comparison ${String(unreachable)}`);
      }
    }
  }
  if (same.length === 1) return { kind: 'matched', wallet: same[0] };
  if (same.length > 1 || sawAmbiguous) return { kind: 'ambiguous' };
  if (sawUnknown) return { kind: 'unknown' };
  return { kind: 'different' };
}
