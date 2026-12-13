import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { TradeProviderId } from '@prisma/client';
import type { TradeProvider } from './trade-provider';

/** Injection token for the list of providers this build can trade with (trading.module.ts). */
export const TRADE_PROVIDERS = 'TRADE_PROVIDERS';

/**
 * The providers this build can trade with, by id. The database can name one that is not here (a route set early, a trade
 * left open by a build that had it), so a lookup by a stored id can miss and every caller has to say what that means.
 */
@Injectable()
export class TradeProviders {
  private readonly logger = new Logger(TradeProviders.name);
  private readonly byId: ReadonlyMap<TradeProviderId, TradeProvider>;

  constructor(@Inject(TRADE_PROVIDERS) providers: readonly TradeProvider[]) {
    this.byId = new Map(providers.map((provider) => [provider.id, provider]));
    if (this.byId.size !== providers.length) {
      throw new Error('Two trade providers are registered under one id');
    }
  }

  find(id: TradeProviderId): TradeProvider | null {
    return this.byId.get(id) ?? null;
  }

  /** The provider an existing trade was placed with; 503 (logged) when this build does not have it. */
  require(id: TradeProviderId): TradeProvider {
    const provider = this.find(id);
    if (provider) return provider;
    this.logger.error(`Trade provider ${id} is not registered in this build`);
    throw new ServiceUnavailableException(
      'This trade cannot be looked up right now. Please try again later or contact support.',
    );
  }
}
