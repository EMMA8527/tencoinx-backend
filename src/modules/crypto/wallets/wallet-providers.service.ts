import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { WalletProviderId } from '@prisma/client';
import { PlatformSettingsService } from '../../../services/platform-settings/platform-settings.service';
import type { WalletProvider } from './wallet-provider';

/** Injection token for the wallet companies this build can talk to (wallets.module.ts). */
export const WALLET_PROVIDERS = 'WALLET_PROVIDERS';

/**
 * The wallet companies this build can talk to, by id. Anything about a wallet that exists goes to the company stored on
 * it (`find`, `require`). Only a wallet that does not exist yet, and what we list for customers to choose from, goes by
 * the setting (`forNewWallets`).
 */
@Injectable()
export class WalletProviders {
  private readonly logger = new Logger(WalletProviders.name);
  private readonly byId: ReadonlyMap<WalletProviderId, WalletProvider>;

  constructor(
    @Inject(WALLET_PROVIDERS) providers: readonly WalletProvider[],
    @Inject(PlatformSettingsService)
    private readonly settings: Pick<PlatformSettingsService, 'getRecord'>,
  ) {
    this.byId = new Map(providers.map((provider) => [provider.id, provider]));
    if (this.byId.size !== providers.length) {
      throw new Error('Two wallet providers are registered under one id');
    }
  }

  find(id: WalletProviderId): WalletProvider | null {
    return this.byId.get(id) ?? null;
  }

  /** Every company of this build. */
  all(): WalletProvider[] {
    return [...this.byId.values()];
  }

  /** The company that holds a wallet or sent a transaction; 503 (logged) when this build does not have it. */
  require(id: WalletProviderId): WalletProvider {
    const provider = this.find(id);
    if (provider) return provider;
    this.logger.error(`Wallet provider ${id} is not registered in this build`);
    throw new ServiceUnavailableException(
      'This wallet is unavailable right now. Please try again later or contact support.',
    );
  }

  /** The company new wallets are made at (PlatformSetting.newWalletProvider), read every time so a change is immediate. */
  async forNewWallets(): Promise<WalletProvider> {
    return this.require((await this.settings.getRecord()).newWalletProvider);
  }
}
