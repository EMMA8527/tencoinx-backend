import type { CryptoNetworkCode } from './yellowcard.types';

/**
 * Our chains (an OpenXSwitch slug, canonicalChain form) and the network Yellow Card sends and receives on for each. Many
 * to one: OpenXSwitch writes some chains in two ways (as QuidaxService's own map has them). A chain that is not here is
 * not traded with Yellow Card, never guessed: crypto sent on another network than the wallet's is lost.
 * Yellow Card has no BEP20. Its networks that need a memo (XLM, XRP, TON) are left out: our wallets carry none.
 */
const NETWORK_BY_CHAIN: ReadonlyMap<string, CryptoNetworkCode> = new Map([
  ['tron', 'TRC20'],
  ['trx', 'TRC20'],
  ['eth', 'ERC20'],
  ['ethereum', 'ERC20'],
  ['base', 'BASE'],
  ['polygon', 'POLYGON'],
  ['matic', 'POLYGON'],
  ['sol', 'SOL'],
  ['solana', 'SOL'],
  ['celo', 'CELO'],
  ['avax', 'AVAX'],
  ['avalanche', 'AVAX'],
]);

/** Yellow Card's network for a chain slug, or null when it has none. Pure, O(1). */
export function yellowCardNetwork(chainSlug: string): CryptoNetworkCode | null {
  return NETWORK_BY_CHAIN.get(chainSlug.trim().toLowerCase()) ?? null;
}
