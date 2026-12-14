/**
 * Chain names as we store and compare them (B74, B83). A wallet's CryptoWallet.chain is the trimmed lower-case form of
 * the chain's OpenXSwitch slug (OpenXSwitchChains resolves a name or slug to it), so the unique (user_id, chain) index
 * on active wallets stops a second one for one chain however the app spells it.
 */

/**
 * Our chains, whoever holds the wallet (D-036), each with the other spellings a stored chain may have: OpenXSwitch lists
 * some chains under their coin. Every company's own names, and every trading company's networks, are mapped from these,
 * so a chain is added here first. A stored chain that is not here still receives and sends; it is only not traded.
 */
const CHAINS = {
  bitcoin: ['btc'],
  ethereum: ['eth'],
  bsc: ['bnb_smart_chain'],
  tron: ['trx'],
  polygon: ['matic'],
  solana: ['sol'],
  base: [],
  avalanche: ['avax'],
  ton: [],
  celo: [],
} as const satisfies Record<string, readonly string[]>;

export type ChainSlug = keyof typeof CHAINS;

const isChainSlug = (value: string): value is ChainSlug =>
  Object.hasOwn(CHAINS, value);

export const CHAIN_SLUGS: readonly ChainSlug[] =
  Object.keys(CHAINS).filter(isChainSlug);

const CHAIN_BY_SPELLING: ReadonlyMap<string, ChainSlug> = new Map(
  CHAIN_SLUGS.flatMap((slug) =>
    [slug, ...CHAINS[slug]].map((spelling) => [spelling, slug] as const),
  ),
);

/** Our chain for a stored one, in any case; null when it is not in the table, which is never a guess. Pure, O(1). */
export function knownChain(chain: string): ChainSlug | null {
  return CHAIN_BY_SPELLING.get(canonicalChain(chain)) ?? null;
}

/** What a transaction's page starts with on each chain's own explorer; the hash follows. */
const EXPLORER_TX: Record<ChainSlug, string> = {
  bitcoin: 'https://mempool.space/tx/',
  ethereum: 'https://etherscan.io/tx/',
  bsc: 'https://bscscan.com/tx/',
  tron: 'https://tronscan.org/#/transaction/',
  polygon: 'https://polygonscan.com/tx/',
  solana: 'https://solscan.io/tx/',
  base: 'https://basescan.org/tx/',
  avalanche: 'https://snowtrace.io/tx/',
  ton: 'https://tonscan.org/tx/',
  celo: 'https://celoscan.io/tx/',
};

/** The transaction on its chain's explorer; null for a chain we do not know, never another chain's explorer. O(1). */
export function explorerTxUrl(chain: string, hash: string): string | null {
  const known = knownChain(chain);
  return known && `${EXPLORER_TX[known]}${hash}`;
}

/**
 * L4: a chain as clients send it, an OpenXSwitch chain's `name` or `slug` ("BNB Smart Chain (BEP20)", "tron"). What
 * validates it is membership in OpenXSwitch's list (OpenXSwitchChains.resolve, a 400 otherwise); this pattern only caps
 * the length and keeps a safe character class: ASCII letters, digits, space and the punctuation real chain names use
 * (. _ - ( ) / + : ,), with at least one letter or digit. No control characters, quotes, `%`, `\` or `;`.
 */
export const CHAIN_NAME = /^(?=.*[A-Za-z0-9])[A-Za-z0-9 ._()/+:,-]{1,64}$/;

/** The stored form of a chain name. Pure, O(length). */
export function canonicalChain(chain: string): string {
  return chain.trim().toLowerCase();
}

/**
 * M-2: a token symbol as we store and compare it on balance lines (CryptoWalletAsset.tokenSymbol) and withdrawals:
 * trimmed, upper case. A CHECK in the init migration holds the stored form, so the unique (wallet, token, chain) index
 * cannot be dodged by case. Pure, O(length).
 */
export function canonicalTokenSymbol(symbol: string): string {
  return symbol.trim().toUpperCase();
}
