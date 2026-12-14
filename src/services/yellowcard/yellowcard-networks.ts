import { knownChain, type ChainSlug } from '../../modules/crypto/lib/chains';
import type { CryptoNetworkCode } from './yellowcard.types';

/**
 * The network Yellow Card sends and receives on for each of our chains, or null. Crypto sent on another network than the
 * wallet's is lost, so a chain is never guessed. Yellow Card has no BEP20. TON needs a memo, which our wallets do not
 * carry.
 */
const NETWORKS: Record<ChainSlug, CryptoNetworkCode | null> = {
  tron: 'TRC20',
  ethereum: 'ERC20',
  base: 'BASE',
  polygon: 'POLYGON',
  solana: 'SOL',
  celo: 'CELO',
  avalanche: 'AVAX',
  bsc: null,
  bitcoin: null,
  ton: null,
};

/** Yellow Card's network for a stored chain, or null when it has none. Pure, O(1). */
export function yellowCardNetwork(chain: string): CryptoNetworkCode | null {
  const known = knownChain(chain);
  return known && NETWORKS[known];
}
