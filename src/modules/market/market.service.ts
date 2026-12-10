import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import axios from 'axios';
import { PrismaService } from 'src/prisma/prisma.service';
import { ApiKeyService } from 'src/services/api-key/api-key.service';
import { OpenXSwitchService } from 'src/services/openxswitch/openxswitch.service';
import { isMarketData, type MarketDataItem } from './market-data.type';

/**
 * CoinMarketCap listings (B21, D-007). With a Pro API key (PlatformSetting coinmarketcapApiKey, header X-CMC_PRO_API_KEY)
 * the Pro endpoint is used; without one, or when it fails, the keyless public endpoint; when both fail, the last indexed
 * Markets row. Docs: coinmarketcap.com/api/documentation/guides/get-top-coins-by-market-cap and pro-api-reference
 * (cryptocurrency#listings-latest, GET /v3/cryptocurrency/listings/latest).
 */
const CMC_PRO_LISTINGS =
  'https://pro-api.coinmarketcap.com/v3/cryptocurrency/listings/latest';
const CMC_KEYLESS_LISTINGS =
  'https://pro-api.coinmarketcap.com/public-api/v3/cryptocurrency/listings/latest';
/** Each call is bounded, so a slow CMC answer costs at most this per source. */
const CMC_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 30 * 1000;

type CacheEntry = { timestamp: number; data: MarketDataItem[] };

type CmcQuote = {
  price: number;
  volume24h: number;
  marketCap: number;
  change1h: number;
  change24h: number;
  change7d: number;
  symbol: string | null;
};

type TickerQuery = {
  search?: string;
  symbol?: string;
  baseCurrency?: string;
  start?: number;
  limit?: number;
};

@Injectable()
export class MarketService {
  private readonly logger = new Logger(MarketService.name);
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly openXSwitchService: OpenXSwitchService,
    private readonly prisma: PrismaService,
    private readonly apiKeys: ApiKeyService,
  ) {}

  /**
   * Helper to get coin friendly name fallback
   */
  getCoinName(symbol: string): string {
    const clean = symbol.replace(/^r/i, '').toUpperCase();
    return clean;
  }

  /**
   * Helper to get coin logo URL fallback
   */
  getCoinLogo(symbol: string): string {
    const clean = symbol.replace(/^r/i, '').toLowerCase();
    return `https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/128/color/${clean}.png`;
  }

  /** Market tickers: cached for 30s, then Pro (keyed), keyless, and the indexed Markets table, in that order. */
  async getTickers(query?: TickerQuery) {
    const start = Math.max(1, Number(query?.start) || 1);
    const limit = Math.min(100, Math.max(1, Number(query?.limit) || 10));
    const baseCurrency = (query?.baseCurrency || 'USD').toUpperCase();
    const cacheKey = `${start}_${limit}_${baseCurrency}`;

    let formatted: MarketDataItem[] = [];
    const cached = this.cache.get(cacheKey);

    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
      formatted = cached.data;
    } else {
      const fresh = await this.fetchListings(start, limit, baseCurrency);
      if (fresh.length > 0) {
        formatted = fresh;
        this.cache.set(cacheKey, { timestamp: Date.now(), data: fresh });
      } else if (cached) {
        formatted = cached.data;
      }
    }

    if (formatted.length === 0) {
      formatted = await this.indexedListings(start, limit, baseCurrency);
    }

    // Apply optional filters
    let result = formatted;
    if (query?.symbol?.trim()) {
      const sym = query.symbol.trim().toUpperCase();
      result = result.filter(
        (c) =>
          c.symbol.toUpperCase() === sym || c.baseCoin.toUpperCase() === sym,
      );
    }

    if (query?.search?.trim()) {
      const q = query.search.trim().toLowerCase();
      result = result.filter(
        (c) =>
          c.symbol.toLowerCase().includes(q) ||
          c.name.toLowerCase().includes(q) ||
          c.baseCoin.toLowerCase().includes(q),
      );
    }

    return {
      success: true,
      total: result.length,
      start,
      limit,
      data: result,
    };
  }

  /** Pro when a key is set, then keyless. Empty when neither answered with a list. Never throws. */
  private async fetchListings(
    start: number,
    limit: number,
    baseCurrency: string,
  ): Promise<MarketDataItem[]> {
    const params = { start, limit, convert: baseCurrency };
    const apiKey = await this.apiKeys.getCoinMarketCapApiKey().catch(() => '');
    if (apiKey) {
      const items = await this.request('pro', CMC_PRO_LISTINGS, params, {
        'X-CMC_PRO_API_KEY': apiKey,
      });
      if (items.length) return formatListings(items, baseCurrency);
    }
    const items = await this.request('keyless', CMC_KEYLESS_LISTINGS, params);
    return formatListings(items, baseCurrency);
  }

  /** One CMC call. The list under `data`, or [] on any failure (logged without the key or the body). */
  private async request(
    source: 'pro' | 'keyless',
    url: string,
    params: Record<string, string | number>,
    headers: Record<string, string> = {},
  ): Promise<unknown[]> {
    try {
      const response = await axios.get<unknown>(url, {
        params,
        timeout: CMC_TIMEOUT_MS,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'TenCoinx/1.0',
          ...headers,
        },
      });
      const body = response.data;
      const data = isRecord(body) ? body.data : undefined;
      if (isUnknownArray(data)) return data;
      this.logger.warn(`CMC ${source} listings answered without a list`);
    } catch (error: unknown) {
      const status = axios.isAxiosError(error)
        ? error.response?.status
        : undefined;
      this.logger.warn(
        `CMC ${source} listings failed${status ? ` (${status})` : ''}: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
    return [];
  }

  private async indexedListings(
    start: number,
    limit: number,
    baseCurrency: string,
  ): Promise<MarketDataItem[]> {
    const lastIndexedMarket = await this.prisma.markets.findFirst({
      where: {
        currency: baseCurrency,
        isCryptoToFiatPrice: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!lastIndexedMarket) return [];

    const indexedData = lastIndexedMarket.data;
    if (!isMarketData(indexedData)) {
      this.logger.error(
        'Latest indexed market data is not in the expected format',
      );
      throw new InternalServerErrorException(
        'Latest indexed market data is invalid',
      );
    }
    return indexedData.filter(
      (price) => price.rank >= start && price.rank < start + limit,
    );
  }

  /**
   * Retrieve ticker details combining CMC or OpenXSwitch
   */
  async getTickerDetails(symbol: string, baseCurrency: string = 'USD') {
    const cleanSymbol = symbol.toUpperCase();

    // Check CMC first
    try {
      const tickers = await this.getTickers({
        symbol: cleanSymbol,
        baseCurrency,
        start: 1,
        limit: 100,
      });
      const found = tickers.data.find(
        (t) =>
          t.symbol.toUpperCase() === cleanSymbol ||
          t.baseCoin.toUpperCase() === cleanSymbol,
      );
      if (found) {
        return {
          success: true,
          data: found,
        };
      }
    } catch (error: unknown) {
      this.logger.warn(
        `Ticker details for ${cleanSymbol} unavailable: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }

    return {
      success: true,
      data: {},
    };
  }

  /**
   * Retrieve raw fiat prices from OpenXSwitch
   */
  async getFiatPrices(baseCurrency: string = 'USD', coins?: string) {
    return this.openXSwitchService.getFiatPrices({
      baseCurrency,
      coins,
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Array.isArray narrows unknown to any[]; this keeps the elements unknown. */
function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function num(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The quote for `currency`. CMC documents two shapes for listings: an array of quotes with a `symbol` (the v3 reference,
 * and the keyless endpoint), and an object keyed by currency (its guide's example). Both are read. O(quotes).
 */
function pickQuote(raw: unknown, currency: string): CmcQuote {
  let quote: Record<string, unknown> = {};
  if (Array.isArray(raw)) {
    const records = raw.filter(isRecord);
    quote =
      records.find(
        (q) =>
          typeof q.symbol === 'string' && q.symbol.toUpperCase() === currency,
      ) ??
      records[0] ??
      {};
  } else if (isRecord(raw)) {
    const keyed = raw[currency] ?? Object.values(raw)[0];
    quote = isRecord(keyed) ? { symbol: currency, ...keyed } : {};
  }
  return {
    price: num(quote.price),
    volume24h: num(quote.volume_24h),
    marketCap: num(quote.market_cap),
    change1h: num(quote.percent_change_1h),
    change24h: num(quote.percent_change_24h),
    change7d: num(quote.percent_change_7d),
    symbol: typeof quote.symbol === 'string' ? quote.symbol : null,
  };
}

/** CMC listings to the response items the app reads (unchanged shape). Entries without an id or symbol are dropped. */
function formatListings(
  items: unknown[],
  baseCurrency: string,
): MarketDataItem[] {
  const out: MarketDataItem[] = [];
  for (const coin of items) {
    if (!isRecord(coin)) continue;
    const id = numOrNull(coin.id);
    const symbol =
      typeof coin.symbol === 'string' ? coin.symbol.toUpperCase() : '';
    if (id === null || !symbol) continue;
    const quote = pickQuote(coin.quote, baseCurrency);
    const rank = numOrNull(coin.cmc_rank) ?? 1;
    // Display only; price itself stays the number CMC sent.
    const formattedPrice =
      quote.price < 1
        ? quote.price.toFixed(4)
        : quote.price.toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          });
    out.push({
      id,
      cmcId: id,
      rank,
      cmc_rank: rank,
      symbol,
      baseCoin: symbol,
      quoteCoin: quote.symbol || baseCurrency,
      name: typeof coin.name === 'string' && coin.name ? coin.name : symbol,
      logo: `https://s2.coinmarketcap.com/static/img/coins/64x64/${id}.png`,
      price: quote.price,
      change24h: quote.change24h,
      percent_change_24h: quote.change24h,
      percent_change_1h: quote.change1h,
      percent_change_7d: quote.change7d,
      volume24h: quote.volume24h,
      marketCap: quote.marketCap,
      circulatingSupply: numOrNull(coin.circulating_supply),
      totalSupply: numOrNull(coin.total_supply),
      maxSupply: numOrNull(coin.max_supply),
      formattedPrice: `${baseCurrency === 'USD' ? '$' : `${baseCurrency} `}${formattedPrice}`,
      status: 'online',
    });
  }
  return out;
}
