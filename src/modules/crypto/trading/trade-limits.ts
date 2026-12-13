import { Prisma } from '@prisma/client';
import { currencyDecimals } from '../../../utils/currency.util';

/** Our own limits for a route (trade_routes), or a provider's. Amounts per trade, in `currency`. */
export interface OwnLimits {
  readonly currency: string;
  readonly min: Prisma.Decimal;
  readonly max: Prisma.Decimal;
}

export interface ProviderLimits {
  readonly currency: string;
  /** Null: the provider did not say. */
  readonly min: Prisma.Decimal | null;
  /** 0: the provider sets no maximum (its docs: "0 means unlimited"). Null: it did not say. */
  readonly max: Prisma.Decimal | null;
}

export type TradeLimits =
  | {
      readonly ok: true;
      readonly currency: string;
      readonly min: Prisma.Decimal;
      readonly max: Prisma.Decimal;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'unknown-currency'
        /** Two currencies can never be compared here: that would need a rate, and a limit must not depend on one. */
        | 'currencies-differ'
        | 'own-limits-invalid'
        | 'provider-limits-unknown'
        /** Our range and the provider's do not meet: no amount is allowed by both. */
        | 'no-amount-allowed';
    };

/**
 * The limits a trade must keep (YC3, B214): the higher minimum and the lower maximum of ours and every provider limit that
 * applies (the channel's, and the coin's where it states one). The same for a buy and a sale: the caller passes the route
 * and the provider limits of that direction. The minimum is rounded up and the maximum down to what the currency can
 * express, so both ends are amounts a customer can really trade. Our maximum always applies, also when the provider has
 * none. Pure, O(provider limits).
 */
export function effectiveTradeLimits(
  own: OwnLimits,
  provider: readonly ProviderLimits[],
): TradeLimits {
  const { currency } = own;
  const decimals = currencyDecimals(currency);
  if (decimals === null) return { ok: false, reason: 'unknown-currency' };
  if (!own.min.gt(0) || own.max.lt(own.min)) {
    return { ok: false, reason: 'own-limits-invalid' };
  }
  let { min, max } = own;
  for (const limits of provider) {
    if (limits.currency !== currency) {
      return { ok: false, reason: 'currencies-differ' };
    }
    if (limits.min === null || limits.max === null) {
      return { ok: false, reason: 'provider-limits-unknown' };
    }
    min = Prisma.Decimal.max(min, limits.min);
    if (!limits.max.isZero()) max = Prisma.Decimal.min(max, limits.max);
  }
  min = min.toDecimalPlaces(decimals, Prisma.Decimal.ROUND_UP);
  max = max.toDecimalPlaces(decimals, Prisma.Decimal.ROUND_DOWN);
  return max.lt(min)
    ? { ok: false, reason: 'no-amount-allowed' }
    : { ok: true, currency, min, max };
}
