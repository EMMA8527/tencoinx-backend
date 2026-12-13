import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { PaymentMethodType, TradeDirection } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { TradeProvider } from './trade-provider';
import { TradeProviders } from './trade-providers.service';

export const TRADE_NOT_AVAILABLE: Record<TradeDirection, string> = {
  BUY: 'Buying crypto is not available in your country yet.',
  SELL: 'Selling crypto is not available in your country yet.',
};

/**
 * YC1 (D-022): picks the provider of a NEW trade from trade_routes. A trade that exists keeps the provider saved on it
 * (TradeProviders), so changing or closing a route never moves one.
 */
@Injectable()
export class TradeRoutes {
  private readonly logger = new Logger(TradeRoutes.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly providers: TradeProviders,
  ) {}

  /**
   * The provider of the enabled route, or a 400. Never another provider instead: that would change the price, the fees and
   * who holds the customer's data. `countryCode` is the caller's stored profile country, never request input. One read by
   * unique key, not cached, so closing a route stops the next trade.
   */
  async providerForNewTrade(input: {
    countryCode: string;
    direction: TradeDirection;
    paymentMethod: PaymentMethodType;
  }): Promise<TradeProvider> {
    const { direction, paymentMethod } = input;
    const countryCode = input.countryCode.trim().toUpperCase();
    const route = await this.prisma.tradeRoute.findUnique({
      where: {
        countryCode_direction_paymentMethod: {
          countryCode,
          direction,
          paymentMethod,
        },
      },
      select: { provider: true, enabled: true },
    });
    if (route?.enabled) {
      const provider = this.providers.find(route.provider);
      if (provider) return provider;
      this.logger.error(
        `Trade route ${countryCode}/${direction}/${paymentMethod} is enabled for ${route.provider}, which is not registered in this build: trade refused`,
      );
    }
    throw new BadRequestException(TRADE_NOT_AVAILABLE[direction]);
  }
}
