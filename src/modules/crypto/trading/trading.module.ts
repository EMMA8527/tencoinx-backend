import { Module } from '@nestjs/common';
import { QuidaxModule } from '../../../services/quidax/quidax.module';
import { CountryReadinessService } from './country-readiness.service';
import { MobileMoneyBuys } from './mobile-money-buys.service';
import { QuidaxProvider } from './quidax.provider';
import type { TradeProvider } from './trade-provider';
import { TRADE_PROVIDERS, TradeProviders } from './trade-providers.service';
import { TradeRoutes } from './trade-routes.service';
import { YellowCardCustomers } from './yellowcard-customers.service';

/** The trade providers and the routes that pick one (YC1). PrismaService, IdentityVault,
 * NotificationService and OpenXSwitchChains are global. */
@Module({
  imports: [QuidaxModule],
  providers: [
    QuidaxProvider,
    {
      provide: TRADE_PROVIDERS,
      useFactory: (quidax: QuidaxProvider): TradeProvider[] => [quidax],
      inject: [QuidaxProvider],
    },
    TradeProviders,
    CountryReadinessService,
    YellowCardCustomers,
    TradeRoutes,
    MobileMoneyBuys,
  ],
  exports: [
    QuidaxProvider,
    TradeProviders,
    CountryReadinessService,
    YellowCardCustomers,
    TradeRoutes,
    MobileMoneyBuys,
  ],
})
export class TradingModule {}
