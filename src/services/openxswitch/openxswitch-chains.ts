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

/** Lookup tables over the supported list, keyed by canonicalChain (trimmed, lower case). */
export type ChainIndex = {
  bySlug: ReadonlyMap<string, ChainIdentity>;
  byName: ReadonlyMap<string, ChainIdentity>;
};

/**
 * Whether two chain texts name the same chain. `unknown`: at least one is not in OpenXSwitch's list and the two texts
 * also differ, so nothing can vouch for them being the same chain.
 */
export type ChainComparison = 'same' | 'different' | 'unknown';

/** How long the supported list is reused. It changes only when OpenXSwitch adds a chain or token. */
export const SUPPORTED_TOKENS_TTL_MS = 5 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Builds the slug and name tables from the tokens-with-chains list. Every `blockchains[]` entry with a slug counts; its
 * name defaults to the slug. A name shared by two different slugs is ambiguous and left out (sending it is a 400, never
 * a guess); a slug always wins over a name equal to it. Entries that are not objects are skipped. Pure; O(tokens x chains).
 */
export function buildChainIndex(tokens: readonly unknown[]): ChainIndex {
  const bySlug = new Map<string, ChainIdentity>();
  for (const token of tokens) {
    if (!isRecord(token) || !Array.isArray(token.blockchains)) continue;
    for (const entry of token.blockchains) {
      if (!isRecord(entry)) continue;
      const slug = nonEmpty(entry.slug);
      if (!slug) continue;
      const key = canonicalChain(slug);
      if (!bySlug.has(key)) {
        bySlug.set(key, { slug, name: nonEmpty(entry.name) ?? slug });
      }
    }
  }

  const byName = new Map<string, ChainIdentity>();
  const ambiguous = new Set<string>();
  for (const chain of bySlug.values()) {
    const key = canonicalChain(chain.name);
    if (bySlug.has(key) || ambiguous.has(key)) continue;
    const seen = byName.get(key);
    if (seen && seen.slug !== chain.slug) {
      byName.delete(key);
      ambiguous.add(key);
      continue;
    }
    byName.set(key, chain);
  }
  return { bySlug, byName };
}

/** The chain `input` names, by slug first, then by display name, in any case; null when the list has no such chain. O(1). */
export function lookupChain(
  index: ChainIndex,
  input: string,
): ChainIdentity | null {
  const key = canonicalChain(input);
  return index.bySlug.get(key) ?? index.byName.get(key) ?? null;
}

/**
 * Same chain or not, under the canonical identity. Two texts that resolve compare by slug. Otherwise only an exact
 * canonical match (same text up to case and spaces at the ends) is `same`; anything else is `unknown`, which callers
 * must treat as "do not act automatically". Pure; O(1).
 */
export function compareChains(
  index: ChainIndex,
  a: string,
  b: string,
): ChainComparison {
  const left = lookupChain(index, a);
  const right = lookupChain(index, b);
  if (left && right) return left.slug === right.slug ? 'same' : 'different';
  return canonicalChain(a) === canonicalChain(b) ? 'same' : 'unknown';
}

type Loaded = { tokens: unknown[]; index: ChainIndex; loadedAt: number };

/**
 * OpenXSwitch's supported tokens and chains, cached for SUPPORTED_TOKENS_TTL_MS (B2), and the canonical chain identity
 * built from them (B81, B83, L3, L4). One instance per process (global module). Concurrent callers on a cold or expired
 * cache share one fetch. When a refresh fails, the last list is served (logged); with no list at all, 503.
 */
@Injectable()
export class OpenXSwitchChains {
  private readonly logger = new Logger(OpenXSwitchChains.name);
  private cache: Loaded | null = null;
  private refreshing: Promise<Loaded> | null = null;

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

  /** The canonical chain for whatever the app or OpenXSwitch wrote (slug or name, any case); null when not listed. */
  async resolve(input: string): Promise<ChainIdentity | null> {
    return lookupChain((await this.load()).index, input);
  }

  async compare(a: string, b: string): Promise<ChainComparison> {
    return compareChains((await this.load()).index, a, b);
  }

  private async load(): Promise<Loaded> {
    const cached = this.cache;
    if (cached && Date.now() - cached.loadedAt < SUPPORTED_TOKENS_TTL_MS) {
      return cached;
    }
    this.refreshing ??= this.fetch().finally(() => {
      this.refreshing = null;
    });
    try {
      return await this.refreshing;
    } catch (error) {
      if (cached) {
        this.logger.warn(
          `Supported tokens served from a stale copy: ${redactForLog(error)}`,
        );
        return cached;
      }
      throw new ServiceUnavailableException(
        'Supported tokens are unavailable right now. Please try again shortly.',
      );
    }
  }

  private async fetch(): Promise<Loaded> {
    const tokens = await this.lib.getSupportTokensWithBlockchain();
    const loaded = {
      tokens,
      index: buildChainIndex(tokens),
      loadedAt: Date.now(),
    };
    this.cache = loaded;
    return loaded;
  }
}
