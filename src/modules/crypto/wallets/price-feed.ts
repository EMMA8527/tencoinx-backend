/** Where token prices come from. Separate from the wallet companies: wallets can move without the prices moving. */
export interface PriceFeed {
  /** Prices of one unit of each token in `baseCurrency` (USD by default), as text. Throws when there are none to give. */
  getFiatPrices(query?: FiatPriceQuery): Promise<FiatPrices>;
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
