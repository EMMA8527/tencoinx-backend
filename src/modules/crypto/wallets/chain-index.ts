import { canonicalChain } from '../lib/chains';

/** One chain as a wallet company lists it, and which of our chains it is (B83/L3). */
export type ChainIdentity = {
  /** Ours (lib/chains.ts): what we store on a wallet and derive keys from. Mapped by the company's adapter. */
  chain: string;
  /** The company's own name for it, exactly as listed: what its requests carry. */
  slug: string;
  /** The display name ("BNB Smart Chain"), which the app may send instead. */
  name: string;
};

/** Lookup tables over one company's chain list. Built once per list by indexChains; read-only afterwards. */
export type ChainIndex = {
  /** By the slug exactly as listed (trimmed, case kept). An exact slug names its own chain, whatever else matches (L-3). */
  byExactSlug: ReadonlyMap<string, ChainIdentity>;
  /** By canonicalChain(slug). Only keys that are not in `ambiguous`. */
  bySlug: ReadonlyMap<string, ChainIdentity>;
  /**
   * B2.4 F-A: by ChainIdentity.chain, for the chains we STORE (lookupStoredChain), and the only map it reads
   * (B2.5 N-2). Every listed slug except the `slugClashes`: unlike `bySlug`, a display name another chain carries does
   * not remove a key, because a stored chain is always ours, never a name.
   */
  byStoredSlug: ReadonlyMap<string, ChainIdentity>;
  /** By canonicalChain(name), keys not in `ambiguous`. For texts a client or the company sends, not stored chains. */
  byName: ReadonlyMap<string, ChainIdentity>;
  /**
   * Canonical texts that name more than one chain: a display name shared by two chains, a display name equal (up to case)
   * to another chain's slug (L-3), or two slugs that differ only in case. Such a text resolves only as an exact slug.
   */
  ambiguous: ReadonlySet<string>;
  /** Canonical slugs listed under two spellings ("BSC" and "bsc"). Never resolved, even exactly: both would be one wallet. */
  slugClashes: ReadonlySet<string>;
};

/** What a chain text names under the index. */
export type ChainLookup =
  | { kind: 'found'; chain: ChainIdentity }
  /** More than one chain answers to it (L-3). A client gets a 400 asking for the slug; an event is not applied. */
  | { kind: 'ambiguous' }
  /** Not in the list (yet). */
  | { kind: 'unknown' };

/**
 * Whether a chain text the company reported names the chain one of our wallets is on (compareChains has the exact rules).
 * - `unknown`: the reported text is not in the company's list (and is not the wallet's own unlisted text): a fresher
 *   list may settle it.
 * - `ambiguous`: either text names more than one chain: no list will settle it; a person must.
 */
export type ChainComparison = 'same' | 'different' | 'ambiguous' | 'unknown';

/** One company's chains. A caller that looks up more than one thing for one purpose takes one snapshot (B2.4 F-B). */
export interface ChainDirectory {
  /** The token list GET /crypto/tokens-with-chains answers with, as it is: the app's contract. */
  supportedTokens(): Promise<unknown[]>;
  /** What chain the app or the company wrote, under the current list. */
  resolve(input: string): Promise<ChainLookup>;
  snapshot(): Promise<ChainIndex>;
  /** A caller met a text the list does not know; it may be new. Never waits, never throws. */
  requestRefresh(): void;
}

/**
 * Builds the lookup tables from a company's chains. The first entry for a slug counts. L-3: a text that more than one
 * chain answers to (see ChainIndex.ambiguous) is never resolved by name or by case-insensitive slug, so it can never pick
 * the wrong chain. Two listed chains mapped to one of ours clash too. Pure; O(chains).
 */
export function indexChains(chains: Iterable<ChainIdentity>): ChainIndex {
  const byExactSlug = new Map<string, ChainIdentity>();
  for (const chain of chains) {
    if (!byExactSlug.has(chain.slug)) byExactSlug.set(chain.slug, chain);
  }

  const bySlug = new Map<string, ChainIdentity>();
  const byStoredSlug = new Map<string, ChainIdentity>();
  const ambiguous = new Set<string>();
  const slugClashes = new Set<string>();
  for (const chain of byExactSlug.values()) {
    const key = canonicalChain(chain.slug);
    if (bySlug.has(key)) slugClashes.add(key);
    else bySlug.set(key, chain);
    if (byStoredSlug.has(chain.chain)) slugClashes.add(chain.chain);
    else byStoredSlug.set(chain.chain, chain);
  }
  for (const key of slugClashes) byStoredSlug.delete(key);

  // Each canonical name, with every chain that carries it.
  const nameOwners = new Map<string, ChainIdentity[]>();
  for (const chain of byExactSlug.values()) {
    const key = canonicalChain(chain.name);
    const owners = nameOwners.get(key);
    if (owners) owners.push(chain);
    else nameOwners.set(key, [chain]);
  }
  const byName = new Map<string, ChainIdentity>();
  for (const [key, owners] of nameOwners) {
    const slugOwner = bySlug.get(key) ?? byStoredSlug.get(key);
    if (owners.length > 1 || (slugOwner && slugOwner !== owners[0])) {
      ambiguous.add(key);
    } else if (!slugOwner) {
      byName.set(key, owners[0]);
    }
  }
  for (const key of slugClashes) ambiguous.add(key);
  for (const key of ambiguous) {
    bySlug.delete(key);
    byName.delete(key);
  }
  return { byExactSlug, bySlug, byStoredSlug, byName, ambiguous, slugClashes };
}

/**
 * The chain `input` names: an exact slug first (L-3: the app sending the slug always gets that chain), then, in any case,
 * a slug, one of our chains, or a display name that only one chain answers to. O(1).
 */
export function lookupChain(index: ChainIndex, input: string): ChainLookup {
  const key = canonicalChain(input);
  const exact = index.byExactSlug.get(input.trim());
  if (exact && !index.slugClashes.has(key)) {
    return { kind: 'found', chain: exact };
  }
  if (index.ambiguous.has(key)) return { kind: 'ambiguous' };
  const chain =
    index.bySlug.get(key) ??
    index.byStoredSlug.get(key) ??
    index.byName.get(key);
  return chain ? { kind: 'found', chain } : { kind: 'unknown' };
}

/**
 * B2.4 F-A: the chain a STORED chain names. We store a chain as ChainIdentity.chain (crypto.service.ts
 * ensureWallet for wallets; the wallet's chain for transactions and balance lines), so it is looked up among the listed
 * slugs only, by canonical form, and is ambiguous only when two listed slugs share that form (`slugClashes`). Another
 * chain's display name never makes it ambiguous: lookupChain would, and for a listed slug "BSC" next to a chain NAMED
 * "bsc" the stored "bsc" was ambiguous there, which parked every deposit to that wallet and to every wallet sharing its
 * provider wallet id.
 *
 * B2.5 N-2: a stored text that is no listed slug is `unknown`, never found by display name. Every writer stores the
 * slug, so such a text is a chain that has left the list; read as a name, it would be captured by whichever chain is
 * now NAMED like it ("bsc" delisted, chain "bep20" named "bsc"), and that chain's deposits would settle on the "bsc"
 * wallet.
 * Use lookupChain for texts a client or the company sends. O(1).
 */
export function lookupStoredChain(
  index: ChainIndex,
  stored: string,
): ChainLookup {
  const key = canonicalChain(stored);
  if (index.slugClashes.has(key)) return { kind: 'ambiguous' };
  const chain = index.byStoredSlug.get(key);
  return chain ? { kind: 'found', chain } : { kind: 'unknown' };
}

/**
 * Whether `reported` (a chain text from the company: a transaction's or a balance line's) names the chain `stored` (our
 * wallet's chain) is on, under the canonical identity. Pure; O(1).
 *
 * B2.3 F1: both texts are looked up before anything else, so the only shortcut is lookupChain's exact listed slug. Text
 * equality is never trusted first: "BSC" is the slug "bsc" in another case AND, say, chain "bep20"'s display name, so it
 * is `ambiguous`, never `same` as a "bsc" wallet.
 * B2.4 F-A: `stored` is looked up as a stored slug (lookupStoredChain), `reported` under the full rules (lookupChain).
 * - either text names more than one chain (for `stored`: only a real slug clash): `ambiguous`, whatever the other is;
 * - both resolve: `same` or `different` by slug;
 * - neither is in the list: `same` only for the same text up to case and end spaces (a chain the list has dropped),
 *   else `unknown`;
 * - only `reported` is in the list (I2): `different`. `stored` is a slug no listed chain has now (the chain left the
 *   list; B2.5 N-2: whatever chain is NAMED like it), so the reported chain, which is listed, is another chain;
 * - only `stored` is in the list: `unknown`. The reported text may be a spelling a fresher list adds (M-1(a)).
 * Callers act automatically on `same` only.
 */
export function compareChains(
  index: ChainIndex,
  stored: string,
  reported: string,
): ChainComparison {
  const ours = lookupStoredChain(index, stored);
  const theirs = lookupChain(index, reported);
  if (ours.kind === 'ambiguous' || theirs.kind === 'ambiguous') {
    return 'ambiguous';
  }
  if (ours.kind === 'found' && theirs.kind === 'found') {
    return ours.chain.slug === theirs.chain.slug ? 'same' : 'different';
  }
  if (ours.kind === 'unknown' && theirs.kind === 'unknown') {
    return canonicalChain(stored) === canonicalChain(reported)
      ? 'same'
      : 'unknown';
  }
  return theirs.kind === 'found' ? 'different' : 'unknown';
}

/**
 * The company's own name for one of our stored chains, for a request about a wallet on it. A chain that has left its list
 * is asked about by our name, as it always was: the company then answers for itself. O(1).
 */
export function companyChain(index: ChainIndex, stored: string): string {
  const listed = lookupStoredChain(index, stored);
  return listed.kind === 'found' ? listed.chain.slug : stored;
}

export type TradeChain =
  /** The request names a listed chain the asset is configured on; `configured` is how the asset writes it. */
  | { kind: 'found'; chain: ChainIdentity; configured: string }
  /** The request names more than one listed chain. */
  | { kind: 'ambiguous' }
  /** The request names no listed chain. */
  | { kind: 'unknown' }
  /** The request names a listed chain, but none of the asset's networks resolves to it. */
  | { kind: 'not-tradeable' };

/**
 * B95: the chain a trade is on, by the B2.x chain rules, under ONE list snapshot: the same for a quote, a buy and a sale.
 * The request is looked up like any client text (lookupChain), each configured network of the asset the same way, and the
 * trade may go ahead only on a configured network that resolves to the same slug. A configured network that is ambiguous
 * or not listed never matches anything, so a misconfigured network is a clean refusal, not a guess. Pure, O(configured).
 */
export function resolveTradeChain(
  index: ChainIndex,
  configured: readonly string[],
  requested: string,
): TradeChain {
  const wanted = lookupChain(index, requested);
  if (wanted.kind !== 'found') return wanted;
  const match = configured.find((network) => {
    const found = lookupChain(index, network);
    return found.kind === 'found' && found.chain.slug === wanted.chain.slug;
  });
  return match === undefined
    ? { kind: 'not-tradeable' }
    : { ...wanted, configured: match };
}
