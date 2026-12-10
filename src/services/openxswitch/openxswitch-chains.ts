import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { canonicalChain } from '../../modules/crypto/lib/chains';
import type { OpenXSwitchLib } from '../../modules/crypto/lib/openxswitchlib';
import { redactForLog } from '../../utils/text.util';

/**
 * One chain as OpenXSwitch lists it. `slug` is the canonical identity (B83/L3): it is what we store on a wallet, send to
 * OpenXSwitch, and derive keys from. `name` is the display name ("BNB Smart Chain") the app may send instead.
 */
export type ChainIdentity = { slug: string; name: string };

/** Lookup tables over the supported list. Built once per list by buildChainIndex; read-only afterwards. */
export type ChainIndex = {
  /** By the slug exactly as listed (trimmed, case kept). An exact slug names its own chain, whatever else matches (L-3). */
  byExactSlug: ReadonlyMap<string, ChainIdentity>;
  /** By canonicalChain(slug). Only keys that are not in `ambiguous`. */
  bySlug: ReadonlyMap<string, ChainIdentity>;
  /**
   * B2.4 F-A: by canonicalChain(slug), for the chains we STORE (lookupStoredChain), and the only map it reads
   * (B2.5 N-2). Every listed slug except the `slugClashes`: unlike `bySlug`, a display name another chain carries does
   * not remove a key, because a stored chain is always a slug, never a name.
   */
  byStoredSlug: ReadonlyMap<string, ChainIdentity>;
  /** By canonicalChain(name), keys not in `ambiguous`. For texts a client or OpenXSwitch sends, not stored chains. */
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
 * Whether a chain text OpenXSwitch reported names the chain one of our wallets is on (compareChains has the exact rules).
 * - `unknown`: the reported text is not in OpenXSwitch's list (and is not the wallet's own unlisted text): a fresher
 *   list may settle it.
 * - `ambiguous`: either text names more than one chain: no list will settle it; a person must.
 */
export type ChainComparison = 'same' | 'different' | 'ambiguous' | 'unknown';

/** How long the supported list is reused. It changes only when OpenXSwitch adds a chain or token. */
export const SUPPORTED_TOKENS_TTL_MS = 5 * 60 * 1000;

/**
 * L-1: after a failed refresh no new fetch starts for this long, doubling per consecutive failure up to the cap. Callers
 * meanwhile get the stale copy at once (or a 503 with none), instead of each waiting out a provider timeout.
 */
export const CHAIN_LIST_RETRY_MIN_MS = 15 * 1000;
export const CHAIN_LIST_RETRY_MAX_MS = 5 * 60 * 1000;

/**
 * L-1: a copy older than this is never served (503). Six hours rides out a long provider outage for wallets, withdrawals
 * and the token list, but a list nobody could confirm for longer is not trusted to say which chains exist.
 */
export const CHAIN_LIST_MAX_STALE_MS = 6 * 60 * 60 * 1000;

/** M-1: refreshes asked for by an unknown chain text start at most this often, so a stream of such events cannot hammer OpenXSwitch. */
export const CHAIN_LIST_FORCED_REFRESH_MIN_MS = 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Builds the lookup tables from the tokens-with-chains list. Every `blockchains[]` entry with a slug counts; a chain's name
 * is the first one listed for it, defaulting to the slug. Entries that are not objects are skipped. L-3: a text that more
 * than one chain answers to (see ChainIndex.ambiguous) is never resolved by name or by case-insensitive slug, so it can
 * never pick the wrong chain. Pure; O(tokens x chains).
 */
export function buildChainIndex(tokens: readonly unknown[]): ChainIndex {
  const byExactSlug = new Map<string, ChainIdentity>();
  for (const token of tokens) {
    if (!isRecord(token) || !Array.isArray(token.blockchains)) continue;
    for (const entry of token.blockchains) {
      if (!isRecord(entry)) continue;
      const slug = nonEmpty(entry.slug);
      if (slug && !byExactSlug.has(slug)) {
        byExactSlug.set(slug, { slug, name: nonEmpty(entry.name) ?? slug });
      }
    }
  }

  const bySlug = new Map<string, ChainIdentity>();
  const ambiguous = new Set<string>();
  const slugClashes = new Set<string>();
  for (const chain of byExactSlug.values()) {
    const key = canonicalChain(chain.slug);
    if (bySlug.has(key)) slugClashes.add(key);
    else bySlug.set(key, chain);
  }
  const byStoredSlug = new Map(bySlug);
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
    const slugOwner = bySlug.get(key);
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
 * a slug or a display name that only one chain answers to. O(1).
 */
export function lookupChain(index: ChainIndex, input: string): ChainLookup {
  const key = canonicalChain(input);
  const exact = index.byExactSlug.get(input.trim());
  if (exact && !index.slugClashes.has(key)) {
    return { kind: 'found', chain: exact };
  }
  if (index.ambiguous.has(key)) return { kind: 'ambiguous' };
  const chain = index.bySlug.get(key) ?? index.byName.get(key);
  return chain ? { kind: 'found', chain } : { kind: 'unknown' };
}

/**
 * B2.4 F-A: the chain a STORED chain names. We store a chain as canonicalChain(its listed slug) (crypto.service.ts
 * ensureWallet for wallets; the wallet's chain for transactions and balance lines), so it is looked up among the listed
 * slugs only, by canonical form, and is ambiguous only when two listed slugs share that form (`slugClashes`). Another
 * chain's display name never makes it ambiguous: lookupChain would, and for a listed slug "BSC" next to a chain NAMED
 * "bsc" the stored "bsc" was ambiguous there, which parked every deposit to that wallet and to every wallet sharing its
 * OpenXSwitch wallet id.
 *
 * B2.5 N-2: a stored text that is no listed slug is `unknown`, never found by display name. Every writer stores the
 * slug, so such a text is a chain that has left the list; read as a name, it would be captured by whichever chain is
 * now NAMED like it ("bsc" delisted, chain "bep20" named "bsc"), and that chain's deposits would settle on the "bsc"
 * wallet.
 * Use lookupChain for texts a client or OpenXSwitch sends. O(1).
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
 * Whether `reported` (a chain text from OpenXSwitch: a transaction's or a balance line's) names the chain `stored` (our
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

type Loaded = { tokens: unknown[]; index: ChainIndex; loadedAt: number };

/** The wait before the next fetch after `failures` consecutive failed ones (failures >= 1): 15 s, 30 s, ... capped at 5 min. */
export function chainListRetryDelayMs(failures: number): number {
  const doublings = Math.min(Math.max(failures - 1, 0), 16);
  return Math.min(
    CHAIN_LIST_RETRY_MIN_MS * 2 ** doublings,
    CHAIN_LIST_RETRY_MAX_MS,
  );
}

/**
 * OpenXSwitch's supported tokens and chains, and the canonical chain identity built from them (B2, B81, B83, L3, L4).
 * One instance per process (global module). Every fetch is single-flight.
 *
 * Serving (L-1):
 * - a copy younger than SUPPORTED_TOKENS_TTL_MS is served as is;
 * - an expired copy, while OpenXSwitch is healthy, waits for one refresh; if that fails, the copy is served and the
 *   failure starts a backoff (chainListRetryDelayMs);
 * - while backing off, the stale copy is served at once; once the window passes, one refresh runs in the background
 *   and callers keep getting the stale copy without waiting for it;
 * - a copy older than CHAIN_LIST_MAX_STALE_MS is never served: one refresh is tried (unless backing off), else 503;
 * - with no copy at all (a cold start), one fetch is tried (unless backing off), else a clean 503.
 */
@Injectable()
export class OpenXSwitchChains {
  private readonly logger = new Logger(OpenXSwitchChains.name);
  private cache: Loaded | null = null;
  private refreshing: Promise<Loaded> | null = null;
  /** Consecutive failed fetches; 0 while healthy. */
  private failures = 0;
  /** No fetch starts before this time (epoch ms) after a failure. */
  private retryAt = 0;
  /** When the last refresh asked for through requestRefresh started (epoch ms). */
  private lastForcedRefreshAt = 0;

  constructor(
    @Inject('OpenXSwitchLib')
    private readonly lib: Pick<
      OpenXSwitchLib,
      'getSupportTokensWithBlockchain'
    >,
  ) {}

  /** The token list as OpenXSwitch returns it (every page), for the app. */
  async supportedTokens(): Promise<unknown[]> {
    return (await this.load()).tokens;
  }

  /** What chain the app or OpenXSwitch wrote (slug or name, any case), under the current list. */
  async resolve(input: string): Promise<ChainLookup> {
    return lookupChain((await this.load()).index, input);
  }

  /**
   * The whole index, for many lookups against one list (history pages, a set of wallets or balance lines). B2.4 F-B: a
   * webhook delivery or a reconciler item takes ONE snapshot and passes it down, so a refresh landing midway cannot
   * match the wallet under one list and pick its balance line under another.
   */
  async snapshot(): Promise<ChainIndex> {
    return (await this.load()).index;
  }

  /**
   * M-1: a caller met a chain text the list does not know; it may be new. Starts a background refresh unless one ran
   * for this reason within CHAIN_LIST_FORCED_REFRESH_MIN_MS, one is running, or a failure backoff is on. Never waits,
   * never throws.
   */
  requestRefresh(): void {
    const now = Date.now();
    if (now - this.lastForcedRefreshAt < CHAIN_LIST_FORCED_REFRESH_MIN_MS) {
      return;
    }
    if (this.refreshInBackground(now)) this.lastForcedRefreshAt = now;
  }

  private async load(): Promise<Loaded> {
    const now = Date.now();
    const cached = this.cache;
    if (!cached) return this.fetchOr503(now);

    const age = now - cached.loadedAt;
    if (age < SUPPORTED_TOKENS_TTL_MS) return cached;
    if (age >= CHAIN_LIST_MAX_STALE_MS) return this.fetchOr503(now);

    if (this.failures === 0) {
      try {
        return await this.refresh();
      } catch (error) {
        this.logger.warn(
          `Supported tokens served from a stale copy: ${redactForLog(error)}`,
        );
        return cached;
      }
    }
    this.refreshInBackground(now);
    return cached;
  }

  /** One fetch now, unless backing off; a 503 when it fails or may not run. */
  private async fetchOr503(now: number): Promise<Loaded> {
    if (now >= this.retryAt) {
      try {
        return await this.refresh();
      } catch (error) {
        this.logger.warn(
          `Supported tokens unavailable: ${redactForLog(error)}`,
        );
      }
    }
    throw new ServiceUnavailableException(
      'Supported tokens are unavailable right now. Please try again shortly.',
    );
  }

  /** Starts a refresh nobody waits for. False when none was started (one is running, or backing off). */
  private refreshInBackground(now: number): boolean {
    if (this.refreshing || now < this.retryAt) return false;
    this.refresh().catch((error: unknown) => {
      this.logger.warn(
        `Background refresh of supported tokens failed: ${redactForLog(error)}`,
      );
    });
    return true;
  }

  /** The single-flight fetch. Success replaces the copy and ends any backoff; failure extends it. */
  private refresh(): Promise<Loaded> {
    this.refreshing ??= this.lib
      .getSupportTokensWithBlockchain()
      .then(
        (tokens) => {
          const loaded: Loaded = {
            tokens,
            index: buildChainIndex(tokens),
            loadedAt: Date.now(),
          };
          this.cache = loaded;
          this.failures = 0;
          this.retryAt = 0;
          return loaded;
        },
        (error: unknown) => {
          this.failures += 1;
          this.retryAt = Date.now() + chainListRetryDelayMs(this.failures);
          throw error;
        },
      )
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }
}
