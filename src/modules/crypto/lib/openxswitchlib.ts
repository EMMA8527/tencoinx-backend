import { HttpClient } from 'src/services/http-client';
import {
  CryptoWalletBalanceEntity,
  CryptoWalletEntity,
  EndUserEntity,
  OpenXSwitchFeeEstimate,
  OpenXSwitchTransactionObject,
} from './types';
import { randomUUID } from 'crypto';
import { ProviderRejectedException } from 'src/common/errors/provider-rejected.exception';

export type OpenXSwitchConfig = { API_KEY: string; ACCOUNT_ID: string };
export type OpenXSwitchConfigResolver = () => Promise<OpenXSwitchConfig>;

export class OpenXSwitchLib {
  API_KEY: string = '';
  ACCOUNT_ID: string = '';
  http: HttpClient;
  private resolver?: OpenXSwitchConfigResolver;

  constructor(
    config:
      | { API_KEY?: string; ACCOUNT_ID?: string }
      | OpenXSwitchConfigResolver,
  ) {
    if (typeof config === 'function') {
      this.resolver = config;
      this.http = new HttpClient({
        baseURL: 'https://api.openxswitch.com',
        headers: {
          'Content-Type': 'application/json',
        },
      });
    } else {
      this.API_KEY = config.API_KEY || '';
      this.ACCOUNT_ID = config.ACCOUNT_ID || '';
      this.http = new HttpClient({
        baseURL: 'https://api.openxswitch.com',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.API_KEY}`,
        },
      });
    }
  }

  private async ensureConfig(): Promise<void> {
    if (this.resolver) {
      const resolved = await this.resolver();
      this.API_KEY = resolved.API_KEY;
      this.ACCOUNT_ID = resolved.ACCOUNT_ID;
      this.http = new HttpClient({
        baseURL: 'https://api.openxswitch.com',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.API_KEY}`,
        },
      });
    }
  }

  async createUser(payload: {
    email: string;
    name?: string;
  }): Promise<{ data: EndUserEntity }> {
    await this.ensureConfig();

    const urlPath = '/v2/users';
    const body = {
      email: payload.email,
      displayName: payload.name,
    };

    const res = await this.http.post(urlPath, body);

    return res.data;
  }

  async getUserWallets(payload: {
    userId: string;
  }): Promise<{ data: CryptoWalletEntity[] }> {
    await this.ensureConfig();

    const urlPath = '/v2/users/wallets';
    const body = {
      userId: payload.userId,
    };

    const res = await this.http.get(urlPath, { params: body });

    return res.data;
  }

  async createWallet(payload: {
    refId: string;
    blockchain: string;
  }): Promise<CryptoWalletEntity> {
    await this.ensureConfig();

    const urlPath = '/v2/wallets';
    const body = {
      idempotencyKey: randomUUID(),
      accountId: this.ACCOUNT_ID,
      refId: payload.refId,
      blockchain: payload.blockchain,
    };

    const res = await this.http.post(urlPath, body);

    return res.data;
  }

  async getUserWalletBalances(payload: {
    userId: string;
  }): Promise<{
    totalBalanceInUsd: string;
    data: CryptoWalletBalanceEntity[];
  }> {
    await this.ensureConfig();

    const urlPath = '/v2/users/wallets/balances';
    const body = {
      userId: payload.userId,
    };

    const res = await this.http.post(urlPath, body);

    return res.data;
  }

  async getSupportTokensWithBlockchain(payload: {
    chain?: string;
  }): Promise<{ data: any }> {
    await this.ensureConfig();

    const urlPath = `/v2/chains/tokens-with-chains${payload.chain ? `?blockchain=${payload.chain}` : ''}`;

    const res = await this.http.get(urlPath);

    return res.data;
  }

  /** Throws ProviderRejectedException when nothing was sent, so the caller can release the held amount. */
  async withdrawCrypto(payload: {
    idempotencyKey: string;
    refId: string;
    walletId: string;
    address: string;
    amount: string;
    tokenSymbol: string;
    blockchain: string;
  }): Promise<OpenXSwitchTransactionObject> {
    try {
      await this.ensureConfig();
    } catch (error) {
      throw new ProviderRejectedException(
        'Crypto withdrawals are unavailable right now. Please try again later.',
        { cause: error },
      );
    }
    if (!this.API_KEY) {
      throw new ProviderRejectedException(
        'Crypto withdrawals are unavailable right now. Please try again later.',
      );
    }

    const urlPath = '/v2/transactions/withdraw';
    const body = {
      idempotencyKey: payload.idempotencyKey,
      refId: payload.refId,
      walletId: payload.walletId,
      amount: payload.amount,
      withdrawalAddress: payload.address,
      token: payload.tokenSymbol,
      blockchain: payload.blockchain,
    };

    const res = await this.http.post(urlPath, body);

    return res.data;
  }

  /**
   * One transaction by OpenXSwitch's id (GET /v2/transactions). The body's `data`, unchecked: the caller validates it.
   * Rejects with HttpClient's { status, message } on any error, a 404 included.
   */
  async getTransaction(transactionId: string): Promise<unknown> {
    await this.ensureConfiguredForLookup();
    const res = await this.http.get<{ data?: unknown }>('/v2/transactions', {
      params: { transactionId },
    });
    return res?.data;
  }

  /** Outgoing transactions of a wallet with our reference (GET /v2/transactions/list). The body's `data`, unchecked. */
  async listOutgoingTransactionsByRef(payload: {
    walletId: string;
    refId: string;
  }): Promise<unknown> {
    await this.ensureConfiguredForLookup();
    const params = {
      walletId: payload.walletId,
      refId: payload.refId,
      txType: 'outgoing',
      pageNo: '1',
      pageLimit: '10',
    };
    const res = await this.http.get<{ data?: unknown }>(
      '/v2/transactions/list',
      { params },
    );
    return res?.data;
  }

  /** A wallet's balance of one token (GET /v2/wallets/balances). The body's `data`, unchecked. */
  async getWalletTokenBalances(payload: {
    walletId: string;
    token: string;
    blockchain: string;
  }): Promise<unknown> {
    await this.ensureConfiguredForLookup();
    const params = {
      walletId: payload.walletId,
      token: payload.token,
      blockchain: payload.blockchain,
    };
    const res = await this.http.get<{ data?: unknown }>(
      '/v2/wallets/balances',
      { params },
    );
    return res?.data;
  }

  private async ensureConfiguredForLookup(): Promise<void> {
    await this.ensureConfig();
    if (!this.API_KEY) {
      throw new Error('OpenXSwitch is not configured');
    }
  }

  /** Network fee for a withdrawal; OpenXSwitch deducts it from the amount sent. */
  async estimateWithdrawFee(payload: {
    walletId: string;
    amount: string;
    address: string;
    tokenSymbol: string;
    blockchain: string;
  }): Promise<OpenXSwitchFeeEstimate> {
    await this.ensureConfig();

    const urlPath = '/v2/transactions/estimate-fee';
    const params = {
      walletId: payload.walletId,
      token: payload.tokenSymbol,
      blockchain: payload.blockchain,
      amount: payload.amount,
      toAddress: payload.address,
    };

    const res = await this.http.get(urlPath, { params });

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
    await this.ensureConfig();

    const base = payload?.baseCurrency || 'USD';
    const urlPath = `/v1/markets/prices?baseCurrency=${encodeURIComponent(base)}${payload?.coins ? `&coins=${encodeURIComponent(payload.coins)}` : ''}`;
    const res: any = await this.http.get(urlPath);
    const data =
      res?.data || (typeof res === 'object' && !res?.success ? res : {});
    return { success: true, baseCurrency: base, data };
  }
}
