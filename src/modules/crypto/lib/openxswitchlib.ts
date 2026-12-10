import { HttpClient } from 'src/services/http-client';
import {
  CryptoWalletBalanceEntity,
  CryptoWalletEntity,
  EndUserEntity,
  OpenXSwitchFeeEstimate,
  OpenXSwitchTransactionObject,
} from './types';
import { ProviderRejectedException } from 'src/common/errors/provider-rejected.exception';
import { openXSwitchAccountFingerprint } from './openxswitch-account';

export const OPENXSWITCH_BASE_URL = 'https://api.openxswitch.com';

export type OpenXSwitchConfig = { API_KEY: string; ACCOUNT_ID: string };
export type OpenXSwitchConfigResolver = () => Promise<OpenXSwitchConfig>;

/** B85: tokens-with-chains is paged. 100 per page and at most 50 pages: 5,000 tokens, far above today's list. */
const TOKEN_LIST_PAGE_LIMIT = 100;
const TOKEN_LIST_MAX_PAGES = 50;
/**
 * L-1: one page of the token list (at most 100 small objects) normally answers well under a second. The client's general
 * 30 s timeout is sized for withdrawals, not for a list that webhooks and wallet requests can wait on: a page slower than
 * 5 s means OpenXSwitch is in trouble, and OpenXSwitchChains then serves its last copy instead. The whole read is also
 * capped, so a slow provider costs at most 15 s however many pages there are.
 */
const TOKEN_LIST_PAGE_TIMEOUT_MS = 5_000;
const TOKEN_LIST_TOTAL_TIMEOUT_MS = 15_000;

const WITHDRAWALS_UNAVAILABLE =
  'Crypto withdrawals are unavailable right now. Please try again later.';

/**
 * OpenXSwitch API client. One HTTP client serves every call, and the credentials are resolved for each call and sent with
 * that request only (L7). Nothing per call is stored on the instance, so two calls running at once, or a key changed
 * between them, can never send one call's request with the other's key. That is what lets withdrawCrypto promise that the
 * account it checked is the account it sends to.
 */
export class OpenXSwitchLib {
  readonly http = new HttpClient({
    baseURL: OPENXSWITCH_BASE_URL,
    headers: { 'Content-Type': 'application/json' },
  });
  private readonly resolver: OpenXSwitchConfigResolver;

  constructor(
    config:
      | { API_KEY?: string; ACCOUNT_ID?: string }
      | OpenXSwitchConfigResolver,
  ) {
    this.resolver =
      typeof config === 'function'
        ? config
        : () =>
            Promise.resolve({
              API_KEY: config.API_KEY ?? '',
              ACCOUNT_ID: config.ACCOUNT_ID ?? '',
            });
  }

  /** The credentials as they are now. Read once per call; never cached on the instance. */
  resolveConfig(): Promise<OpenXSwitchConfig> {
    return this.resolver();
  }

  /** The account the current key points at (openxswitch-account.ts). Throws when no key is set, as every request would. */
  async accountFingerprint(): Promise<string> {
    return openXSwitchAccountFingerprint(
      OPENXSWITCH_BASE_URL,
      (await this.requireConfig()).API_KEY,
    );
  }

  async createUser(payload: {
    email: string;
    name?: string;
  }): Promise<{ data: EndUserEntity }> {
    const config = await this.resolveConfig();
    const body = { email: payload.email, displayName: payload.name };
    const res = await this.http.post<{ data: { data: EndUserEntity } }>(
      '/v2/users',
      body,
      this.auth(config),
    );
    return res.data;
  }

  async getUserWallets(payload: {
    userId: string;
  }): Promise<{ data: CryptoWalletEntity[] }> {
    const config = await this.resolveConfig();
    const res = await this.http.get<{ data: { data: CryptoWalletEntity[] } }>(
      '/v2/users/wallets',
      {
        ...this.auth(config),
        params: { userId: payload.userId },
      },
    );
    return res.data;
  }

  /** B74: pass a key derived from (customer, chain) so a retried or raced call returns the wallet already made. */
  async createWallet(payload: {
    refId: string;
    blockchain: string;
    idempotencyKey: string;
  }): Promise<CryptoWalletEntity> {
    const config = await this.resolveConfig();
    const body = {
      idempotencyKey: payload.idempotencyKey,
      accountId: config.ACCOUNT_ID,
      refId: payload.refId,
      blockchain: payload.blockchain,
    };
    const res = await this.http.post<{ data: CryptoWalletEntity }>(
      '/v2/wallets',
      body,
      this.auth(config),
    );
    return res.data;
  }

  async getUserWalletBalances(payload: { userId: string }): Promise<{
    totalBalanceInUsd: string;
    data: CryptoWalletBalanceEntity[];
  }> {
    const config = await this.resolveConfig();
    const res = await this.http.post<{
      data: { totalBalanceInUsd: string; data: CryptoWalletBalanceEntity[] };
    }>(
      '/v2/users/wallets/balances',
      { userId: payload.userId },
      this.auth(config),
    );
    return res.data;
  }

  /**
   * Every token OpenXSwitch supports, with the chains it is on (GET /v2/chains/tokens-with-chains), across every page
   * (B85). The body is { success, data: Token[], totalPage, pageNo, pageLimit }; pages are requested with `pageNo` and
   * `pageLimit` (OpenXSwitch's pagination guide; its default page is 10 items). The list is returned unfiltered and
   * unparsed beyond being an array: OpenXSwitchChains caches it and builds the chain identity from it.
   *
   * Where the list ends: at `totalPage` when it is a positive integer. Without a usable `totalPage` (L-2), a full page
   * (as many items as the page size OpenXSwitch echoes in `pageLimit`, else the size asked for) means there may be more,
   * so the next page is read; a shorter or empty page is the last.
   *
   * Never partial: a list longer than TOKEN_LIST_MAX_PAGES pages, a page that is not an array, a page number that comes
   * back different from the one asked for (pagination ignored, so pages would repeat), or a page slower than
   * TOKEN_LIST_PAGE_TIMEOUT_MS (or the whole read past TOKEN_LIST_TOTAL_TIMEOUT_MS) throws. An incomplete list would
   * wrongly refuse real chains, so the caller serves its last good copy instead. O(pages).
   */
  async getSupportTokensWithBlockchain(): Promise<unknown[]> {
    const config = await this.resolveConfig();
    const deadline = Date.now() + TOKEN_LIST_TOTAL_TIMEOUT_MS;
    const tokens: unknown[] = [];
    for (let pageNo = 1; ; pageNo++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `OpenXSwitch token list not read within ${TOKEN_LIST_TOTAL_TIMEOUT_MS} ms (stopped before page ${pageNo})`,
        );
      }
      const body = await this.http.get<{
        data?: unknown;
        totalPage?: unknown;
        pageNo?: unknown;
        pageLimit?: unknown;
      }>('/v2/chains/tokens-with-chains', {
        ...this.auth(config),
        params: { pageNo, pageLimit: TOKEN_LIST_PAGE_LIMIT },
        timeout: Math.min(TOKEN_LIST_PAGE_TIMEOUT_MS, remaining),
      });
      const page: unknown = body?.data;
      if (!isUnknownArray(page)) {
        throw new Error(`OpenXSwitch returned no token list on page ${pageNo}`);
      }
      if (body.pageNo !== undefined && Number(body.pageNo) !== pageNo) {
        throw new Error(
          `OpenXSwitch answered another page when asked for page ${pageNo}`,
        );
      }
      tokens.push(...page);

      if (page.length === 0) return tokens;
      const totalPage = positiveInteger(body.totalPage);
      const isLastPage =
        totalPage !== null
          ? pageNo >= totalPage
          : page.length <
            (positiveInteger(body.pageLimit) ?? TOKEN_LIST_PAGE_LIMIT);
      if (isLastPage) return tokens;
      if (pageNo >= TOKEN_LIST_MAX_PAGES) {
        throw new Error(
          `OpenXSwitch token list has more than the ${TOKEN_LIST_MAX_PAGES} pages read (totalPage=${totalPage ?? 'absent'})`,
        );
      }
    }
  }

  /**
   * Sends a withdrawal. Throws ProviderRejectedException when nothing was sent, so the caller can release the held amount.
   *
   * `providerAccount` is the fingerprint recorded on the withdrawal before this call (B62). The credentials are resolved
   * once, checked against it, and the request goes out with exactly those credentials: if the keys changed in between,
   * the withdrawal is refused unsent, so the account a withdrawal names is always the account it went to.
   */
  async withdrawCrypto(payload: {
    idempotencyKey: string;
    refId: string;
    providerAccount: string;
    walletId: string;
    address: string;
    amount: string;
    tokenSymbol: string;
    blockchain: string;
  }): Promise<OpenXSwitchTransactionObject> {
    let config: OpenXSwitchConfig;
    try {
      config = await this.resolveConfig();
    } catch (error) {
      throw new ProviderRejectedException(WITHDRAWALS_UNAVAILABLE, {
        cause: error,
      });
    }
    if (!config.API_KEY) {
      throw new ProviderRejectedException(WITHDRAWALS_UNAVAILABLE);
    }
    if (
      openXSwitchAccountFingerprint(OPENXSWITCH_BASE_URL, config.API_KEY) !==
      payload.providerAccount
    ) {
      throw new ProviderRejectedException(
        'Crypto services were reconfigured. Please try again.',
      );
    }

    const body = {
      idempotencyKey: payload.idempotencyKey,
      refId: payload.refId,
      walletId: payload.walletId,
      amount: payload.amount,
      withdrawalAddress: payload.address,
      token: payload.tokenSymbol,
      blockchain: payload.blockchain,
    };
    const res = await this.http.post<{ data: OpenXSwitchTransactionObject }>(
      '/v2/transactions/withdraw',
      body,
      this.auth(config),
    );
    return res.data;
  }

  /**
   * One transaction by OpenXSwitch's id (GET /v2/transactions). The body's `data`, unchecked: the caller validates it.
   * Rejects with HttpClient's { status, message } on any error, a 404 included.
   */
  async getTransaction(transactionId: string): Promise<unknown> {
    const config = await this.requireConfig();
    const res = await this.http.get<{ data?: unknown }>('/v2/transactions', {
      ...this.auth(config),
      params: { transactionId },
    });
    return res?.data;
  }

  /** Outgoing transactions of a wallet with our reference (GET /v2/transactions/list). The body's `data`, unchecked. */
  async listOutgoingTransactionsByRef(payload: {
    walletId: string;
    refId: string;
  }): Promise<unknown> {
    const config = await this.requireConfig();
    const res = await this.http.get<{ data?: unknown }>(
      '/v2/transactions/list',
      {
        ...this.auth(config),
        params: {
          walletId: payload.walletId,
          refId: payload.refId,
          txType: 'outgoing',
          pageNo: '1',
          pageLimit: '10',
        },
      },
    );
    return res?.data;
  }

  /** A wallet's balance of one token (GET /v2/wallets/balances). The body's `data`, unchecked. */
  async getWalletTokenBalances(payload: {
    walletId: string;
    token: string;
    blockchain: string;
  }): Promise<unknown> {
    const config = await this.requireConfig();
    const res = await this.http.get<{ data?: unknown }>(
      '/v2/wallets/balances',
      {
        ...this.auth(config),
        params: {
          walletId: payload.walletId,
          token: payload.token,
          blockchain: payload.blockchain,
        },
      },
    );
    return res?.data;
  }

  /** Network fee for a withdrawal; OpenXSwitch deducts it from the amount sent. */
  async estimateWithdrawFee(payload: {
    walletId: string;
    amount: string;
    address: string;
    tokenSymbol: string;
    blockchain: string;
  }): Promise<OpenXSwitchFeeEstimate> {
    const config = await this.resolveConfig();
    const res = await this.http.get<{ data: OpenXSwitchFeeEstimate }>(
      '/v2/transactions/estimate-fee',
      {
        ...this.auth(config),
        params: {
          walletId: payload.walletId,
          token: payload.tokenSymbol,
          blockchain: payload.blockchain,
          amount: payload.amount,
          toAddress: payload.address,
        },
      },
    );
    return res.data;
  }

  async getFiatPrices(payload?: {
    baseCurrency?: string;
    coins?: string;
  }): Promise<{
    success: boolean;
    baseCurrency?: string;
    data: Record<string, string>;
  }> {
    const config = await this.resolveConfig();
    const base = payload?.baseCurrency || 'USD';
    const res = await this.http.get<unknown>('/v1/markets/prices', {
      ...this.auth(config),
      params: {
        baseCurrency: base,
        ...(payload?.coins ? { coins: payload.coins } : {}),
      },
    });
    // Prices arrive either wrapped ({ data }) or as the bare map; anything else is no prices.
    const body = asStringRecord(res);
    const wrapped = isObject(res) ? asStringRecord(res.data) : null;
    const data = wrapped ?? (body && !('success' in body) ? body : {});
    return { success: true, baseCurrency: base, data };
  }

  private async requireConfig(): Promise<OpenXSwitchConfig> {
    const config = await this.resolveConfig();
    if (!config.API_KEY) {
      throw new Error('OpenXSwitch is not configured');
    }
    return config;
  }

  private auth(config: OpenXSwitchConfig) {
    return { headers: { Authorization: `Bearer ${config.API_KEY}` } };
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A price map: every value a string or finite number (kept as text), else null. O(n) in the number of entries. */
function asStringRecord(value: unknown): Record<string, string> | null {
  if (!isObject(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item;
    else if (typeof item === 'number' && Number.isFinite(item)) {
      out[key] = String(item);
    } else return null;
  }
  return out;
}

/** Array.isArray narrows unknown to any[]; this keeps the elements unknown. */
function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/** A number or numeric string that is a whole number of at least 1; null otherwise (absent, 0, "abc", 2.5). */
function positiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}
