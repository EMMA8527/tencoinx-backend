import {
  compareChains,
  type ChainIndex,
  type OpenXSwitchChains,
} from '../../../services/openxswitch/openxswitch-chains';

export type ChainDirectory = Pick<
  OpenXSwitchChains,
  'resolve' | 'snapshot' | 'requestRefresh'
>;

/**
 * B81 / M-2 / B2.3 F1: whether a balance line OpenXSwitch reported on `lineChain` belongs to a wallet on `walletChain`.
 * Only a `same` comparison under the canonical identity counts (compareChains): there is no text shortcut, so a line
 * spelled with a text that names more than one chain ("BSC" next to a chain named "BSC") never settles a "bsc" wallet.
 * Pure; O(1).
 */
export function balanceLineOnWalletChain(
  index: ChainIndex,
  walletChain: string,
  lineChain: string,
): boolean {
  return compareChains(index, walletChain, lineChain) === 'same';
}

/**
 * Which of the wallets sharing one provider wallet id an OpenXSwitch event belongs to (M-1).
 * - `matched`: exactly one wallet is on the event's chain, and no wallet's own chain text is ambiguous.
 * - `unknown`: the event's chain text is not in the list, so no wallet can be vouched for or ruled out. A fresher list may
 *   settle it: the caller asks for one and answers retry-later.
 * - `different`: the text resolves, and to a chain none of the wallets is on (I2: a wallet whose own chain has left the
 *   list is not on it either). A list refresh will not change that.
 * - `ambiguous`: more than one wallet answers to it, the text names more than one chain (L-3), or a wallet's own chain
 *   is a real slug clash (two listed slugs that differ only in case). B2.4 F-A: a wallet's own chain is a stored slug
 *   (lookupStoredChain), so another chain's display name equal to it never makes it ambiguous, and never blocks the
 *   sibling wallets sharing its OpenXSwitch wallet id.
 * Only `matched` may be applied. Answering anything else never picks a wallet.
 */
export type WalletMatch<W> =
  | { kind: 'matched'; wallet: W }
  | { kind: 'unknown' }
  | { kind: 'different' }
  | { kind: 'ambiguous' };

/**
 * Matches an event's chain against `candidates` (the rows sharing a provider wallet id; OpenXSwitch gives a customer one
 * EVM address for every EVM chain), all against one list snapshot so a refresh landing midway cannot mix two lists.
 * B2.3 F1: no text shortcut. Every candidate is compared under the canonical identity, so an exact text match is only
 * `same` when the list says so (an exact listed slug, or a text no listed chain answers to). Pure; O(candidates).
 */
export function walletForChain<W extends { chain: string }>(
  index: ChainIndex,
  candidates: readonly W[],
  eventChain: string,
): WalletMatch<W> {
  const same: W[] = [];
  let sawUnknown = false;
  let sawAmbiguous = false;
  for (const wallet of candidates) {
    const comparison = compareChains(index, wallet.chain, eventChain);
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
  if (same.length > 1 || sawAmbiguous) return { kind: 'ambiguous' };
  if (same.length === 1) return { kind: 'matched', wallet: same[0] };
  if (sawUnknown) return { kind: 'unknown' };
  return { kind: 'different' };
}
