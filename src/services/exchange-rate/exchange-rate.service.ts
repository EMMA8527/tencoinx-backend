import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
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
 * Every rate the app shows or uses comes from the stored rows (getRate, listRates), which ExchangeRateSyncService keeps
 * fresh from Yellow Card (YC3). A row is served whatever its age; `syncedAt` says how old it is. getLiveRate asks Yellow
 * Card itself; nothing calls it today.
 */
@Injectable()
export class ExchangeRateService {
  private readonly logger = new Logger(ExchangeRateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly yellowCardService: YellowCardService,
  ) {}

  /** Live Yellow Card rate, preferring the locale of the customer's country when several share a currency. Not stored. */
  async getLiveRate(
    currency: string,
    countryCode?: string | null,
  ): Promise<ExchangeRateView> {
    const code = currency.toUpperCase();
    if (code === 'USD') return this.usdRate();

    const answer = await this.yellowCardService.rates(code);
    if (answer.kind !== 'ok') {
      this.logger.warn(`Live rate request for ${code} failed: ${answer.kind}`);
      throw new ServiceUnavailableException(
        `Live exchange rate for ${code} is currently unavailable`,
      );
    }

    const matches = answer.value.filter(
      (r) => r.code === code && r.buy.gt(0) && r.sell.gt(0),
    );
    const rate =
      matches.find(
        (r) => countryCode && r.locale === countryCode.toUpperCase(),
      ) ?? matches[0];
    if (!rate) {
      throw new ServiceUnavailableException(
        `Live exchange rate for ${code} is currently unavailable`,
      );
    }

    return {
      currency: code,
      baseCurrency: 'USD',
      buy: rate.buy.toNumber(),
      sell: rate.sell.toNumber(),
      usdToLocal: rate.sell.toNumber(),
      rateId: rate.rateId,
      source: 'YELLOWCARD_LIVE',
      syncedAt: new Date(),
    };
  }

  /** The stored rate. */
  async getRate(currency: string): Promise<ExchangeRateView> {
    const code = currency.toUpperCase();
    if (code === 'USD') return this.usdRate();

    const rate = await this.prisma.exchangeRate.findUnique({
      where: { currency: code },
    });
    if (!rate) {
      throw new ServiceUnavailableException(
        `Exchange rate for ${code} is currently unavailable`,
      );
    }

    return this.toView(rate);
  }

  async listRates(): Promise<ExchangeRateView[]> {
    const rates = await this.prisma.exchangeRate.findMany({
      orderBy: { currency: 'asc' },
    });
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
