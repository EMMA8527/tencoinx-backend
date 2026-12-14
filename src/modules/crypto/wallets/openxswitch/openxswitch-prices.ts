import { Injectable, Logger } from '@nestjs/common';
import type { FiatPriceQuery, FiatPrices, PriceFeed } from '../price-feed';
import { OpenXSwitchClient } from './openxswitch-client';

const CACHE_TTL_MS = 30 * 1000;

/**
 * OpenXSwitch's prices, reused for 30 seconds, and for longer only while it does not answer: then for ever, unless the
 * caller sets a limit (B325). OpenXSwitch gives a price no time of its own, so its age counts from when we asked.
 */
@Injectable()
export class OpenXSwitchPrices implements PriceFeed {
  private readonly logger = new Logger(OpenXSwitchPrices.name);
  private readonly pricesCache = new Map<
    string,
    { data: Record<string, string>; timestamp: number }
  >();

  constructor(private readonly client: OpenXSwitchClient) {}

  async getFiatPrices(
    query?: FiatPriceQuery,
    { maxAgeMs = Infinity }: { maxAgeMs?: number } = {},
  ): Promise<FiatPrices> {
    const base = (query?.baseCurrency || 'USD').toUpperCase();
    const cacheKey = `${base}:${query?.coins || 'ALL'}`;
    const now = Date.now();
    const cached = this.pricesCache.get(cacheKey);
    if (cached && now - cached.timestamp < Math.min(CACHE_TTL_MS, maxAgeMs)) {
      return { success: true, baseCurrency: base, data: cached.data };
    }

    try {
      // Answered with the currency as it was asked for; only a cached answer is upper-cased. The app may rely on either.
      const fresh = await this.client.getFiatPrices(query);
      this.pricesCache.set(cacheKey, { data: fresh.data, timestamp: now });
      return fresh;
    } catch (error: unknown) {
      // Read again: the failed request itself may have taken many seconds.
      if (!cached || Date.now() - cached.timestamp > maxAgeMs) throw error;
      this.logger.warn(
        `Failed to fetch fiat prices from OpenXSwitch, serving cached: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return { success: true, baseCurrency: base, data: cached.data };
    }
  }
}
