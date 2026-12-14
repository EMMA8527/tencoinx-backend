/** Where token prices come from. Separate from the wallet companies: wallets can move without the prices moving. */
export interface PriceFeed {
  /**
   * Prices of one unit of each token in `baseCurrency` (USD by default), as text. Throws when there are none to give. A
   * feed that is down may answer with old ones, unless `maxAgeMs` says how old they may be: pass it for any price that
   * decides something (B325), and leave it out for one that is only shown.
   */
  getFiatPrices(
    query?: FiatPriceQuery,
    options?: { maxAgeMs?: number },
  ): Promise<FiatPrices>;
}

/** Injection token for the PriceFeed in use (wallets.module.ts). */
export const PRICE_FEED = 'PRICE_FEED';

export type FiatPriceQuery = {
  baseCurrency?: string;
  /** Comma-separated symbols; every token when absent. */
  coins?: string;
};

/** GET /market/prices answers with this as it is: the app's contract. */
export type FiatPrices = {
  success: boolean;
  baseCurrency?: string;
  data: Record<string, string>;
};
