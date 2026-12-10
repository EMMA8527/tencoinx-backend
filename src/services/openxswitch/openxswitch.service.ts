import { Injectable, Logger } from '@nestjs/common';
import { ApiKeyService } from '../api-key/api-key.service';
import { OpenXSwitchLib } from 'src/modules/crypto/lib/openxswitchlib';
import {
  CryptoWalletBalanceEntity,
  CryptoWalletEntity,
  EndUserEntity,
  OpenXSwitchTransactionObject,
} from 'src/modules/crypto/lib/types';

@Injectable()
export class OpenXSwitchService {
  private readonly logger = new Logger(OpenXSwitchService.name);
  private lib: OpenXSwitchLib;

  constructor(private readonly apiKeyService: ApiKeyService) {
    this.lib = new OpenXSwitchLib(async () => {
      const cfg = await this.apiKeyService.getOpenXSwitchConfig();
      return { API_KEY: cfg.apiKey, ACCOUNT_ID: cfg.accountId };
    });
  }

  get client(): OpenXSwitchLib {
    return this.lib;
  }

  async createUser(payload: {
    email: string;
    name?: string;
  }): Promise<{ data: EndUserEntity }> {
    return this.lib.createUser(payload);
  }

  async getUserWallets(payload: {
    userId: string;
  }): Promise<{ data: CryptoWalletEntity[] }> {
    return this.lib.getUserWallets(payload);
  }

  async getUserWalletBalances(payload: { userId: string }): Promise<{
    totalBalanceInUsd: string;
    data: CryptoWalletBalanceEntity[];
  }> {
    return this.lib.getUserWalletBalances(payload);
  }

  async withdrawCrypto(
    payload: Parameters<OpenXSwitchLib['withdrawCrypto']>[0],
  ): Promise<OpenXSwitchTransactionObject> {
    return this.lib.withdrawCrypto(payload);
  }

  // In-memory cache for market tickers and prices
  private tickersCache: { data: any[]; timestamp: number } | null = null;
  private pricesCache: Map<
    string,
    { data: Record<string, string>; timestamp: number }
  > = new Map();
  private readonly CACHE_TTL_MS = 30 * 1000; // 30 seconds

  async getFiatPrices(payload?: {
    baseCurrency?: string;
    coins?: string;
    forceRefresh?: boolean;
  }): Promise<{
    success: boolean;
    baseCurrency?: string;
    data: Record<string, string>;
  }> {
    const base = (payload?.baseCurrency || 'USD').toUpperCase();
    const cacheKey = `${base}:${payload?.coins || 'ALL'}`;
    const now = Date.now();

    if (!payload?.forceRefresh) {
      const cached = this.pricesCache.get(cacheKey);
      if (cached && now - cached.timestamp < this.CACHE_TTL_MS) {
        return { success: true, baseCurrency: base, data: cached.data };
      }
    }

    try {
      const res = await this.lib.getFiatPrices(payload);
      if (res?.data) {
        this.pricesCache.set(cacheKey, { data: res.data, timestamp: now });
      }
      return res;
    } catch (error: unknown) {
      const cached = this.pricesCache.get(cacheKey);
      if (cached) {
        this.logger.warn(
          `Failed to fetch fiat prices from OpenXSwitch, serving cached: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
        return { success: true, baseCurrency: base, data: cached.data };
      }
      throw error;
    }
  }
}
