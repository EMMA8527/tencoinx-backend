import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import axios from 'axios';
import { PrismaService } from 'src/prisma/prisma.service';
import { OpenXSwitchService } from 'src/services/openxswitch/openxswitch.service';
import { isMarketData } from './market-data.type';

interface CacheEntry {
  timestamp: number;
  data: any[];
}

@Injectable()
export class MarketService {
  private readonly logger = new Logger(MarketService.name);
  private cache: Map<string, CacheEntry> = new Map();
  private readonly CACHE_TTL_MS = 30 * 1000; // 30 seconds

  constructor(
    private readonly openXSwitchService: OpenXSwitchService,
    private readonly prisma: PrismaService,
  ) { }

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

  /**
   * Retrieve market tickers from CoinMarketCap listings API.
   * Endpoint: https://pro-api.coinmarketcap.com/public-api/v3/cryptocurrency/listings/latest?start=1&limit=20&convert=USD
   */
  async getTickers(query?: {
    search?: string;
    symbol?: string;
    baseCurrency?: string;
    start?: number;
    limit?: number;
  }) {
    const start = Math.max(1, Number(query?.start) || 1);
    const limit = Math.min(100, Math.max(1, Number(query?.limit) || 10));
    const baseCurrency = (query?.baseCurrency || 'USD').toUpperCase();
    const cacheKey = `${start}_${limit}_${baseCurrency}`;

    let cmcItems: any[] = [];
    const cached = this.cache.get(cacheKey);

    if (cached && Date.now() - cached.timestamp < this.CACHE_TTL_MS) {
      cmcItems = cached.data;
    } else {
      try {
        const url = `https://pro-api.coinmarketcap.com/public-api/v3/cryptocurrency/listings/latest?start=${start}&limit=${limit}&convert=${baseCurrency}`;
        const response = await axios.get(url, {
          timeout: 8000,
          headers: {
            'Accept': 'application/json',
            'User-Agent': 'TenCoinx/1.0',
          },
        });

        if (response.data?.data && Array.isArray(response.data.data)) {
          cmcItems = response.data.data;
          this.cache.set(cacheKey, { timestamp: Date.now(), data: cmcItems });
        }
      } catch (err: any) {
        this.logger.warn(`CMC listings API fetch failed: ${err.message}. Checking cached or fallback.`);
        if (cached) {
          cmcItems = cached.data;
        }
      }
    }

    // Format CMC listings
    let formatted: any[] = [];

    if (cmcItems.length > 0) {
      formatted = cmcItems.map((coin: any) => {
        const quote = coin.quote?.[0] || {};
        const price = Number(quote.price) || 0;
        const change24h = Number(quote.percent_change_24h) || 0;
        const volume24h = Number(quote.volume_24h) || 0;
        const marketCap = Number(quote.market_cap) || 0;
        const symbol = (coin.symbol || '').toUpperCase();
        const baseCoin = symbol;
        const quoteCoin = quote.symbol || baseCurrency;
        const name = coin.name || symbol;
        const logo = `https://s2.coinmarketcap.com/static/img/coins/64x64/${coin.id}.png`;
        const rank = coin.cmc_rank || 1;

        const formattedPrice =
          price < 1
            ? price.toFixed(4)
            : price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

        return {
          id: coin.id,
          cmcId: coin.id,
          rank,
          cmc_rank: rank,
          symbol,
          baseCoin,
          quoteCoin,
          name,
          logo,
          price,
          change24h,
          percent_change_24h: change24h,
          percent_change_1h: Number(quote.percent_change_1h) || 0,
          percent_change_7d: Number(quote.percent_change_7d) || 0,
          volume24h,
          marketCap,
          circulatingSupply: coin.circulating_supply,
          totalSupply: coin.total_supply,
          maxSupply: coin.max_supply,
          formattedPrice: `${baseCurrency === 'USD' ? '$' : `${baseCurrency} `}${formattedPrice}`,
          status: 'online',
        };
      });
    } else {

      const lastIndexedMarket = await this.prisma.markets.findFirst({
        where: {
          currency: baseCurrency,
          isCryptoToFiatPrice: true,
        },
        orderBy: { createdAt: 'desc' },
      });

      if (lastIndexedMarket) {
        const indexedData = lastIndexedMarket.data;
        if (!isMarketData(indexedData)) {
          this.logger.error('Latest indexed market data is not in the expected format');
          throw new InternalServerErrorException('Latest indexed market data is invalid');
        }

        formatted = indexedData.filter((price) => price.rank >= start && price.rank < start + limit);
      }
    }

    // Apply optional filters
    let result = formatted;
    if (query?.symbol?.trim()) {
      const sym = query.symbol.trim().toUpperCase();
      result = result.filter(
        (c: any) =>
          c.symbol.toUpperCase() === sym ||
          c.baseCoin.toUpperCase() === sym
      );
    }

    if (query?.search?.trim()) {
      const q = query.search.trim().toLowerCase();
      result = result.filter(
        (c: any) =>
          c.symbol.toLowerCase().includes(q) ||
          c.name.toLowerCase().includes(q) ||
          c.baseCoin.toLowerCase().includes(q)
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

  /**
   * Retrieve ticker details combining CMC or OpenXSwitch
   */
  async getTickerDetails(symbol: string, baseCurrency: string = 'USD') {
    const cleanSymbol = symbol.toUpperCase();

    // Check CMC first
    try {
      const tickers = await this.getTickers({ symbol: cleanSymbol, baseCurrency, start: 1, limit: 100 });
      const found = tickers.data?.find(
        (t: any) => t.symbol?.toUpperCase() === cleanSymbol || t.baseCoin?.toUpperCase() === cleanSymbol
      );
      if (found) {
        return {
          success: true,
          data: found,
        };
      }
    } catch (_) { }

  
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
