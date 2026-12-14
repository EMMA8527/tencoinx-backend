import { BadRequestException } from '@nestjs/common';
import { PaymentMethodType, TradeDirection } from '@prisma/client';
import { QuidaxNetwork } from './quidax.interfaces';

/**
 * What Quidax Ramp documents per fiat currency (docs.quidax.io, read 2026-12-14). A currency, a way of paying, a coin or a
 * network that is not written here is refused before Quidax is asked. An entry opens nothing by itself: trade_routes does,
 * and a currency with `needsConfirmation` also needs the confirmations of quidax-route-readiness.ts.
 */
export interface QuidaxCurrency {
  /** Lower case, as Quidax writes it. */
  readonly code: 'ngn' | 'ghs';
  /** The one country whose customers trade in it (ISO 3166-1 alpha-2), also the `country` of the institution list. */
  readonly country: 'NG' | 'GH';
  /** Ways to pay for a buy, and ways a sale is paid out. The first is used when a request names none. */
  readonly payIn: readonly [PaymentMethodType, ...PaymentMethodType[]];
  readonly payOut: readonly [PaymentMethodType, ...PaymentMethodType[]];
  /** Coins and networks, or null to leave them to our asset list and QuidaxService's networks, as Nigeria always has. */
  readonly buyCoins: ReadonlySet<string> | null;
  readonly sellCoins: ReadonlySet<string> | null;
  readonly networks: ReadonlySet<QuidaxNetwork> | null;
  /** Decimals of an amount the customer pays. */
  readonly decimals: 2;
  /**
   * Who bounds one buy: the platform's cryptoBuyMin/Max, or the route's own limits plus what Quidax answers on
   * GET purchase_limits/buy ("Do not hard-code purchase limits"). The platform's are plain numbers meant as naira.
   */
  readonly buyLimits: 'platform' | 'route-and-quidax';
  readonly needsConfirmation: boolean;
}

const NGN: QuidaxCurrency = {
  code: 'ngn',
  country: 'NG',
  payIn: [PaymentMethodType.BANK_TRANSFER],
  payOut: [PaymentMethodType.BANK_TRANSFER],
  buyCoins: null,
  sellCoins: null,
  networks: null,
  decimals: 2,
  buyLimits: 'platform',
  needsConfirmation: false,
};

/**
 * Pay-in: mobile money only (supported-fiat-currency; confirming a virtual account for GHS is a 403). Payout: the sell
 * guide says "Ghana bank account or mobile money account", while the currency page lists mobile money only, so each has its
 * own route. Coins: the enum of both initiate pages. Networks: the documented list, less `lsk`, which we have no wallet for.
 */
const GHS: QuidaxCurrency = {
  code: 'ghs',
  country: 'GH',
  payIn: [PaymentMethodType.MOBILE_MONEY],
  payOut: [PaymentMethodType.MOBILE_MONEY, PaymentMethodType.BANK_TRANSFER],
  buyCoins: new Set(['usdt', 'usdc', 'cngn']),
  sellCoins: new Set(['usdt', 'usdc', 'cngn']),
  networks: new Set([
    QuidaxNetwork.CELO,
    QuidaxNetwork.POLYGON,
    QuidaxNetwork.ERC20,
    QuidaxNetwork.BEP20,
    QuidaxNetwork.SOLANA,
    QuidaxNetwork.BASE,
    QuidaxNetwork.TON,
    QuidaxNetwork.TRC20,
  ]),
  decimals: 2,
  buyLimits: 'route-and-quidax',
  needsConfirmation: true,
};

const ALL = [NGN, GHS] as const;
const BY_CODE: ReadonlyMap<string, QuidaxCurrency> = new Map(
  ALL.map((currency) => [currency.code, currency]),
);
const BY_COUNTRY: ReadonlyMap<string, QuidaxCurrency> = new Map(
  ALL.map((currency) => [currency.country, currency]),
);

/** The currency of a country (ISO code, any case), or null when Quidax does not serve it. O(1). */
export function quidaxCurrencyOfCountry(
  countryCode: string,
): QuidaxCurrency | null {
  return BY_COUNTRY.get(countryCode.trim().toUpperCase()) ?? null;
}

/** The currency's definition, or a 400. O(1). */
export function requireQuidaxCurrency(currency: string): QuidaxCurrency {
  const found = BY_CODE.get(currency.trim().toLowerCase());
  if (!found) {
    throw new BadRequestException(
      `Trading crypto in ${currency.toUpperCase()} is not available`,
    );
  }
  return found;
}

export function quidaxMethods(
  currency: QuidaxCurrency,
  direction: TradeDirection,
): readonly [PaymentMethodType, ...PaymentMethodType[]] {
  return direction === TradeDirection.BUY ? currency.payIn : currency.payOut;
}

/** The definition of an order's currency, or a 400 for a currency, coin or network Quidax does not document for it. O(1). */
export function requireQuidaxPair(input: {
  currency: string;
  direction: TradeDirection;
  token: string;
  network: QuidaxNetwork;
}): QuidaxCurrency {
  const currency = requireQuidaxCurrency(input.currency);
  const coins =
    input.direction === TradeDirection.BUY
      ? currency.buyCoins
      : currency.sellCoins;
  const code = currency.code.toUpperCase();
  if (coins && !coins.has(input.token.trim().toLowerCase())) {
    throw new BadRequestException(
      `${input.token.toUpperCase()} cannot be traded in ${code}`,
    );
  }
  if (currency.networks && !currency.networks.has(input.network)) {
    throw new BadRequestException(
      `The ${input.network} network cannot be used for a trade in ${code}`,
    );
  }
  return currency;
}
