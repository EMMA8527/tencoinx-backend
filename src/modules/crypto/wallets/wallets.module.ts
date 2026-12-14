import { Global, Module } from '@nestjs/common';
import { ApiKeyModule } from '../../../services/api-key/api-key.module';
import { ApiKeyService } from '../../../services/api-key/api-key.service';
import { PlatformSettingsModule } from '../../../services/platform-settings/platform-settings.module';
import { OpenXSwitchChains } from './openxswitch/openxswitch-chains';
import { OpenXSwitchClient } from './openxswitch/openxswitch-client';
import { OpenXSwitchPrices } from './openxswitch/openxswitch-prices';
import { OpenXSwitchProvider } from './openxswitch/openxswitch.provider';
import { PRICE_FEED } from './price-feed';
import type { WalletProvider } from './wallet-provider';
import { WALLET_PROVIDERS, WalletProviders } from './wallet-providers.service';

/**
 * The wallet companies and the price feed (D-036). The one file outside a company's folder that may import from it
 * (eslint.config.mjs): everything else asks WalletProviders, or PRICE_FEED, and gets an interface.
 */
@Global()
@Module({
  imports: [ApiKeyModule, PlatformSettingsModule],
  providers: [
    {
      provide: OpenXSwitchClient,
      useFactory: (keys: ApiKeyService) =>
        new OpenXSwitchClient(async () => {
          const { apiKey, accountId } = await keys.getOpenXSwitchConfig();
          return { API_KEY: apiKey, ACCOUNT_ID: accountId };
        }),
      inject: [ApiKeyService],
    },
    OpenXSwitchChains,
    OpenXSwitchProvider,
    OpenXSwitchPrices,
    {
      provide: WALLET_PROVIDERS,
      useFactory: (openXSwitch: OpenXSwitchProvider): WalletProvider[] => [
        openXSwitch,
      ],
      inject: [OpenXSwitchProvider],
    },
    WalletProviders,
    { provide: PRICE_FEED, useExisting: OpenXSwitchPrices },
  ],
  exports: [WalletProviders, PRICE_FEED],
})
export class WalletsModule {}
