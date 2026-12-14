import {
  LaunchCheck,
  PaymentMethodType,
  Prisma,
  TradeDirection,
} from '@prisma/client';
import { currencyDecimals } from '../../../utils/currency.util';
import { PHONE_COUNTRY_RULES } from '../../../utils/phone.util';
import type { OrderCustomer } from '../../../services/yellowcard/yellowcard.types';
import { readAssetLimits } from '../../../services/yellowcard-catalog/provider-asset-limits';
import { CATALOG_MAX_AGE_MS } from '../../../services/yellowcard-catalog/yellowcard-catalog.service';
import {
  effectiveTradeLimits,
  type ProviderLimits,
  type TradeLimits,
} from './trade-limits';

/**
 * Whether Yellow Card can serve a country, one direction and one payment method at a time (YC3,
 * docs-yellowcard-design.md 1.5). Pure: the facts are gathered by CountryReadinessService.
 */

/** A rate older than this is no "fresh rate" (item 8). As for the catalog: several syncs may fail first. */
export const RATE_MAX_AGE_MS = 60 * 60 * 1000;

/** As a minimum or a maximum, 0 does not narrow anything (effectiveTradeLimits). */
const NO_LIMIT = new Prisma.Decimal(0);

/** `item` is the number in the design's list. Every failure must be gone before a trade is taken. */
export type ReadinessFailure =
  /** Never synced, synced over CATALOG_MAX_AGE_MS ago, or synced from another environment than this server's. */
  | { item: 1; code: 'catalog-stale'; syncedAt: Date | null }
  | { item: 1; code: 'channel-not-active' }
  | { item: 1; code: 'network-not-active' }
  | { item: 2; code: 'phone-rule-missing' }
  | { item: 2; code: 'sms-delivery-not-confirmed' }
  | { item: 3; code: 'country-config-missing' }
  /** Two active configs for one country: which currency and limits apply would be chance. */
  | { item: 3; code: 'country-config-ambiguous' }
  | { item: 3; code: 'country-config-currency-differs'; offered: string[] }
  | { item: 3; code: 'currency-decimals-unknown'; currency: string }
  | { item: 4; code: 'kyc-tiers-missing' }
  /** These tiers have no daily or no monthly limit, which the limit check reads as "no limit". */
  | { item: 4; code: 'kyc-tier-limits-missing'; levels: number[] }
  | { item: 5; code: 'route-limits-missing' }
  | {
      item: 5;
      code: 'route-limits-unusable';
      reason: Extract<TradeLimits, { ok: false }>['reason'];
    }
  | { item: 6; code: 'identity-flow-not-confirmed' }
  | {
      item: 7;
      code: 'customer-fields-unavailable';
      fields: (keyof OrderCustomer)[];
    }
  | { item: 8; code: 'exchange-rate-stale'; syncedAt: Date | null }
  | { item: 9; code: 'no-shared-coin' }
  /** The wallet company's list could not be read, so nothing can be said about item 9. */
  | { item: 9; code: 'coin-list-unavailable' }
  | { item: 10; code: 'refund-route-not-confirmed' }
  | { item: 11; code: 'live-trade-not-confirmed' };

export interface ReadinessScope {
  readonly countryCode: string;
  readonly direction: TradeDirection;
  readonly paymentMethod: PaymentMethodType;
}

export interface ReadinessFacts {
  readonly now: Date;
  /** YELLOWCARD_ENVIRONMENT. */
  readonly serverEnvironment: string;
  readonly catalog: { environment: string; syncedAt: Date } | null;
  /** The active channels of the scope. */
  readonly channels: readonly {
    providerId: string;
    currency: string;
    minAmount: Prisma.Decimal | null;
    maxAmount: Prisma.Decimal | null;
  }[];
  /** Ids of the channels that have an active network of the method's kind. */
  readonly channelsWithNetwork: ReadonlySet<string>;
  /** The country's active configs. */
  readonly configs: readonly {
    currencyCode: string;
    kycTiers: readonly {
      level: number;
      dailyLimitLocal: Prisma.Decimal | null;
      monthlyLimitLocal: Prisma.Decimal | null;
    }[];
  }[];
  readonly route: {
    minAmount: Prisma.Decimal | null;
    maxAmount: Prisma.Decimal | null;
    currency: string | null;
  } | null;
  /** When each currency's stored rate was synced. */
  readonly ratesSyncedAt: ReadonlyMap<string, Date>;
  /** Coins that Yellow Card, the wallet company and our asset list all support; null when that could not be worked out. */
  readonly sharedCoins: readonly { limits: Prisma.JsonValue }[] | null;
  /** What Yellow Card requires and this build cannot take from a verified customer's record in this country. */
  readonly missingCustomerFields: readonly (keyof OrderCustomer)[];
  /** The checks whose newest record for this scope says passed. */
  readonly confirmed: ReadonlySet<LaunchCheck>;
}

/** Empty when ready. O(channels x coins + tiers), both small. */
export function readinessFailures(
  scope: ReadinessScope,
  facts: ReadinessFacts,
): ReadinessFailure[] {
  const { now, configs, confirmed } = facts;
  const failures: ReadinessFailure[] = [];
  const buying = scope.direction === TradeDirection.BUY;
  const side = buying ? 'buy' : 'sell';
  const config = configs.length === 1 ? configs[0] : null;
  const currency = config?.currencyCode.trim().toUpperCase() ?? null;

  // 1. The catalog. A customer who pays by bank transfer names no bank, so only that case needs no network: a payout
  // always names one (the design asked for it on mobile money only).
  const { catalog } = facts;
  if (
    !catalog ||
    catalog.environment !== facts.serverEnvironment ||
    isOlder(catalog.syncedAt, CATALOG_MAX_AGE_MS, now)
  ) {
    const syncedAt = catalog?.syncedAt ?? null;
    failures.push({ item: 1, code: 'catalog-stale', syncedAt });
  }
  const needsNetwork =
    !buying || scope.paymentMethod !== PaymentMethodType.BANK_TRANSFER;
  const reachable = facts.channels.filter(
    ({ providerId }) =>
      !needsNetwork || facts.channelsWithNetwork.has(providerId),
  );
  if (facts.channels.length === 0) {
    failures.push({ item: 1, code: 'channel-not-active' });
  } else if (reachable.length === 0) {
    failures.push({ item: 1, code: 'network-not-active' });
  }

  // 2. Phones.
  if (!Object.hasOwn(PHONE_COUNTRY_RULES, scope.countryCode)) {
    failures.push({ item: 2, code: 'phone-rule-missing' });
  }
  if (!confirmed.has(LaunchCheck.SMS_DELIVERY)) {
    failures.push({ item: 2, code: 'sms-delivery-not-confirmed' });
  }

  // 3. The country config.
  const offered = [...new Set(facts.channels.map((c) => c.currency))].sort();
  if (configs.length === 0) {
    failures.push({ item: 3, code: 'country-config-missing' });
  } else if (currency === null) {
    failures.push({ item: 3, code: 'country-config-ambiguous' });
  } else if (currencyDecimals(currency) === null) {
    failures.push({ item: 3, code: 'currency-decimals-unknown', currency });
  } else if (offered.length > 0 && !offered.includes(currency)) {
    failures.push({
      item: 3,
      code: 'country-config-currency-differs',
      offered,
    });
  }

  // 4. KYC limits. kyc-limits.ts reads "no tier" and "no limit on the tier" alike as unlimited.
  if (config) {
    const unlimited = config.kycTiers.filter(
      (tier) => !tier.dailyLimitLocal || !tier.monthlyLimitLocal,
    );
    if (config.kycTiers.length === 0) {
      failures.push({ item: 4, code: 'kyc-tiers-missing' });
    } else if (unlimited.length > 0) {
      const levels = unlimited.map((tier) => tier.level);
      failures.push({ item: 4, code: 'kyc-tier-limits-missing', levels });
    }
  }

  // 5. Our limits against the provider's, on a channel a customer could use. Ours need not lie inside the provider's: the
  // tighter of the two applies to a trade, so they only have to meet.
  const own = ownLimits(facts.route);
  const perChannel = reachable
    .filter((channel) => channel.currency === currency)
    .map(({ minAmount: min, maxAmount: max, ...channel }) => ({
      limits: { currency: channel.currency, min, max },
    }));
  const comparable = own !== null && own.currency === currency;
  const open = comparable
    ? perChannel.filter(({ limits }) => effectiveTradeLimits(own, [limits]).ok)
    : [];
  if (!own) {
    failures.push({ item: 5, code: 'route-limits-missing' });
  } else if (currency !== null && !comparable) {
    failures.push({
      item: 5,
      code: 'route-limits-unusable',
      reason: 'currencies-differ',
    });
  } else if (perChannel.length > 0 && open.length === 0) {
    const tried = effectiveTradeLimits(own, [perChannel[0].limits]);
    if (!tried.ok) {
      const { reason } = tried;
      failures.push({ item: 5, code: 'route-limits-unusable', reason });
    }
  }

  // 6. Identity.
  if (!confirmed.has(LaunchCheck.IDENTITY_FLOW)) {
    failures.push({ item: 6, code: 'identity-flow-not-confirmed' });
  }

  // 7. The customer's details.
  if (facts.missingCustomerFields.length > 0) {
    failures.push({
      item: 7,
      code: 'customer-fields-unavailable',
      fields: [...facts.missingCustomerFields],
    });
  }

  // 8. The rate.
  if (currency !== null) {
    const syncedAt = facts.ratesSyncedAt.get(currency) ?? null;
    if (!syncedAt || isOlder(syncedAt, RATE_MAX_AGE_MS, now)) {
      failures.push({ item: 8, code: 'exchange-rate-stale', syncedAt });
    }
  }

  // 9. A coin everyone has, whose own limits leave room next to ours and the channel's. Without limits of ours to compare
  // (items 3 and 5 say why), any shared coin will do.
  if (facts.sharedCoins === null) {
    failures.push({ item: 9, code: 'coin-list-unavailable' });
  } else {
    const fits = (stored: Prisma.JsonValue): boolean => {
      if (!comparable) return true;
      const stated = readAssetLimits(stored, side, own.currency);
      if (stated === 'unreadable') return false;
      // A side the coin does not state does not narrow it: the channel's limits are the ones that must be known.
      const coin: ProviderLimits = {
        currency: own.currency,
        min: stated?.min ?? NO_LIMIT,
        max: stated?.max ?? NO_LIMIT,
      };
      return open.length === 0
        ? effectiveTradeLimits(own, [coin]).ok
        : open.some(
            ({ limits }) => effectiveTradeLimits(own, [limits, coin]).ok,
          );
    };
    if (!facts.sharedCoins.some(({ limits }) => fits(limits))) {
      failures.push({ item: 9, code: 'no-shared-coin' });
    }
  }

  // 10 and 11. What only people can confirm.
  if (buying && !confirmed.has(LaunchCheck.REFUND_ROUTE)) {
    failures.push({ item: 10, code: 'refund-route-not-confirmed' });
  }
  if (!confirmed.has(LaunchCheck.LIVE_TRADE)) {
    failures.push({ item: 11, code: 'live-trade-not-confirmed' });
  }
  return failures;
}

function ownLimits(route: ReadinessFacts['route']) {
  return route?.minAmount && route.maxAmount && route.currency
    ? { min: route.minAmount, max: route.maxAmount, currency: route.currency }
    : null;
}

function isOlder(at: Date, maxAgeMs: number, now: Date): boolean {
  return now.getTime() - at.getTime() > maxAgeMs;
}
