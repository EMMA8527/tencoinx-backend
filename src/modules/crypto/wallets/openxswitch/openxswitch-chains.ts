import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { redactForLog } from '../../../../utils/text.util';
import { canonicalChain } from '../../lib/chains';
import {
  type ChainDirectory,
  type ChainIdentity,
  type ChainIndex,
  type ChainLookup,
  indexChains,
  lookupChain,
} from '../chain-index';
import { OpenXSwitchClient } from './openxswitch-client';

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
 * The chains in the tokens-with-chains list. Every `blockchains[]` entry with a slug counts; a chain's name is the first
 * one listed for it, defaulting to the slug. Our own name for it is its slug in lower case: OpenXSwitch's were taken as
 * ours when it was the only company. Entries that are not objects are skipped. Pure; O(tokens x chains).
 */
function* listedChains(tokens: readonly unknown[]): Generator<ChainIdentity> {
  for (const token of tokens) {
    if (!isRecord(token) || !Array.isArray(token.blockchains)) continue;
    for (const entry of token.blockchains) {
      if (!isRecord(entry)) continue;
      const slug = nonEmpty(entry.slug);
      if (slug) {
        yield {
          chain: canonicalChain(slug),
          slug,
          name: nonEmpty(entry.name) ?? slug,
        };
      }
    }
  }
}

export const buildChainIndex = (tokens: readonly unknown[]): ChainIndex =>
  indexChains(listedChains(tokens));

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
export class OpenXSwitchChains implements ChainDirectory {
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
    @Inject(OpenXSwitchClient)
    private readonly client: Pick<
      OpenXSwitchClient,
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
    this.refreshing ??= this.client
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
