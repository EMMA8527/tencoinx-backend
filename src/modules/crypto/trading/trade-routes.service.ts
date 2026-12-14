import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  type PaymentMethodType,
  type TradeDirection,
  TradeProviderId,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CountryReadinessService } from './country-readiness.service';
import type { TradeProvider } from './trade-provider';
import { TradeProviders } from './trade-providers.service';
import {
  confirmedKinds,
  quidaxRouteFailures,
  quidaxTradesFreely,
  readRouteLimits,
  type RouteLimits,
} from './quidax-route-readiness';
import { YellowCardCustomers } from './yellowcard-customers.service';

export interface NewTradeRoute {
  provider: TradeProvider;
  /** The route's own limits per trade, in its currency; null where platform_settings applies (Nigeria). */
  limits: RouteLimits | null;
}

type RouteQuery = {
  userId: string;
  countryCode: string;
  direction: TradeDirection;
  paymentMethod: PaymentMethodType;
};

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
    private readonly readiness: CountryReadinessService,
    private readonly customers: YellowCardCustomers,
  ) {}

  /**
   * The provider of the enabled route, or a 400. Never another provider instead: that would change the price, the fees and
   * who holds the customer's data. `countryCode` is the caller's stored profile country, never request input. One read by
   * unique key, not cached, so closing a route stops the next trade.
   *
   * YC3: a route to Yellow Card must also be ready (countryReadiness) every time it is used, not only when it is turned on:
   * a channel that closed or a catalog nobody could refresh stops new trades with the same 400.
   *
   * D-027: a route to Quidax outside Nigeria must be ready too (quidaxRouteFailures): `enabled` alone never opens Ghana.
   *
   * YC4 (B226): nor may it take a customer whose record does not name them completely, with an ID of `countryCode`. A 400
   * that says what is wrong. Not asked for Quidax either: Nigeria's customers are unaffected.
   */
  async providerForNewTrade(input: RouteQuery): Promise<TradeProvider> {
    return (await this.routeForNewTrade(input)).provider;
  }

  /** As providerForNewTrade, with the route's own limits. */
  async routeForNewTrade(input: RouteQuery): Promise<NewTradeRoute> {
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
      select: {
        provider: true,
        enabled: true,
        minAmount: true,
        maxAmount: true,
        currency: true,
      },
    });
    if (route?.enabled) {
      const provider = this.providers.find(route.provider);
      const name = `Trade route ${countryCode}/${direction}/${paymentMethod}`;
      if (!provider) {
        this.logger.error(
          `${name} is enabled for ${route.provider}, which is not registered in this build: trade refused`,
        );
      } else if (route.provider === TradeProviderId.QUIDAX) {
        if (quidaxTradesFreely(countryCode, direction, paymentMethod))
          return { provider, limits: null };
        const failures = quidaxRouteFailures({
          countryCode,
          direction,
          paymentMethod,
          confirmed: confirmedKinds(
            await this.prisma.tradeRouteConfirmation.findMany({
              where: { countryCode, provider: route.provider },
              select: { confirmation: true, passed: true },
              orderBy: [{ recordedAt: 'asc' }, { id: 'asc' }],
            }),
          ),
          limits: route,
        });
        if (failures.length === 0) {
          return {
            provider,
            limits: route.currency
              ? readRouteLimits(route, route.currency)
              : null,
          };
        }
        this.logger.warn(
          `${name} is enabled for ${route.provider}, but it is not ready: trade refused (${failures.join(', ')})`,
        );
      } else {
        const failures = await this.readiness.recentReadiness({
          countryCode,
          direction,
          paymentMethod,
        });
        if (failures.length === 0) {
          await this.customers.require(input.userId);
          return { provider, limits: null };
        }
        this.logger.warn(
          `${name} is enabled for ${route.provider}, but the country is not ready: trade refused (${failures.map((f) => `${f.item} ${f.code}`).join(', ')})`,
        );
      }
    }
    throw new BadRequestException(TRADE_NOT_AVAILABLE[direction]);
  }
}
