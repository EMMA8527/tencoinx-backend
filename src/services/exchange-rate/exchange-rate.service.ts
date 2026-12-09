import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ExchangeRate } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { YellowCardService } from '../yellowcard/yellowcard.service';

export interface ExchangeRateView {
  currency: string;
  baseCurrency: string;
  buy: number;
  sell: number;
  /** Rate used for conversions and display across the app (the Yellow Card sell rate). */
  usdToLocal: number;
  rateId: string | null;
  source: string;
  syncedAt: Date | null;
}

/**
 * Stored rates are synced from Yellow Card by the admin dashboard, one currency at a time, and are used
 * everywhere except trade quotes, which ask Yellow Card for the live rate.
 */
@Injectable()
export class ExchangeRateService {
  private readonly logger = new Logger(ExchangeRateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly yellowCardService: YellowCardService,
  ) { }

  /** Live Yellow Card rate, preferring the locale of the customer's country when several share a currency. Not stored. */
  async getLiveRate(currency: string, countryCode?: string | null): Promise<ExchangeRateView> {
    const code = currency.toUpperCase();
    if (code === 'USD') return this.usdRate();

    let rates;
    try {
      rates = await this.yellowCardService.getRates(code);
    } catch (error: any) {
      this.logger.warn(`Live rate request for ${code} failed: ${error?.message}`);
      throw new ServiceUnavailableException(`Live exchange rate for ${code} is currently unavailable`);
    }

    const matches = rates.filter(
      (r) => r.code?.toUpperCase() === code && Number(r.buy) > 0 && Number(r.sell) > 0,
    );
    const rate =
      matches.find((r) => countryCode && r.locale?.toUpperCase() === countryCode.toUpperCase()) ?? matches[0];
    if (!rate) {
      throw new ServiceUnavailableException(`Live exchange rate for ${code} is currently unavailable`);
    }

    return {
      currency: code,
      baseCurrency: 'USD',
      buy: Number(rate.buy),
      sell: Number(rate.sell),
      usdToLocal: Number(rate.sell),
      rateId: rate.rateId ?? null,
      source: 'YELLOWCARD_LIVE',
      syncedAt: new Date(),
    };
  }

  /** Stored rate synced from the admin dashboard. */
  async getRate(currency: string): Promise<ExchangeRateView> {
    const code = currency.toUpperCase();
    if (code === 'USD') return this.usdRate();

    const rate = await this.prisma.exchangeRate.findUnique({ where: { currency: code } });
    if (!rate) {
      throw new ServiceUnavailableException(`Exchange rate for ${code} is currently unavailable`);
    }

    return this.toView(rate);
  }

  async listRates(): Promise<ExchangeRateView[]> {
    const rates = await this.prisma.exchangeRate.findMany({ orderBy: { currency: 'asc' } });
    return rates.map((rate) => this.toView(rate));
  }

  private toView(rate: ExchangeRate): ExchangeRateView {
    return {
      currency: rate.currency,
      baseCurrency: rate.baseCurrency,
      buy: rate.buy.toNumber(),
      sell: rate.sell.toNumber(),
      usdToLocal: rate.sell.toNumber(),
      rateId: rate.rateId,
      source: rate.source,
      syncedAt: rate.syncedAt,
    };
  }

  private usdRate(): ExchangeRateView {
    return {
      currency: 'USD',
      baseCurrency: 'USD',
      buy: 1,
      sell: 1,
      usdToLocal: 1,
      rateId: 'USD-USD',
      source: 'FIXED',
      syncedAt: null,
    };
  }
}
