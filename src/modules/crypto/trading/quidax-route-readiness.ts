import {
  PaymentMethodType,
  Prisma,
  RouteConfirmation,
  TradeDirection,
} from '@prisma/client';
import {
  quidaxCurrencyOfCountry,
  quidaxMethods,
} from '../../../services/quidax/quidax-currencies';

/**
 * What still stands between a country and trading with Quidax (D-026, D-027). Pure. Nigeria needs nothing: it has always
 * traded. Ghana needs a person's word on three things no code can check, and our own limits for buys, because the
 * platform's are numbers meant as naira.
 */
export type QuidaxRouteFailure =
  | 'country-not-supported'
  | 'payment-method-not-supported'
  /** Quidax has not confirmed cedis on our account. */
  | 'account-not-confirmed'
  | 'cost-not-agreed'
  | 'licence-not-confirmed'
  | 'route-limits-missing';

const CONFIRMATION_FAILURE: Record<RouteConfirmation, QuidaxRouteFailure> = {
  ACCOUNT_ENABLED: 'account-not-confirmed',
  COST_AGREED: 'cost-not-agreed',
  LICENCE_CONFIRMED: 'licence-not-confirmed',
};

export interface RouteLimits {
  readonly min: Prisma.Decimal;
  readonly max: Prisma.Decimal;
}

export interface QuidaxRouteFacts {
  countryCode: string;
  direction: TradeDirection;
  paymentMethod: PaymentMethodType;
  /** Of each kind, the newest record decides; these passed. */
  confirmed: ReadonlySet<RouteConfirmation>;
  limits: {
    minAmount: Prisma.Decimal | null;
    maxAmount: Prisma.Decimal | null;
    currency: string | null;
  };
}

/** True for a country whose Quidax routes need no facts: decided without a query. */
export function quidaxTradesFreely(
  countryCode: string,
  direction: TradeDirection,
  paymentMethod: PaymentMethodType,
): boolean {
  const currency = quidaxCurrencyOfCountry(countryCode);
  return (
    currency !== null &&
    !currency.needsConfirmation &&
    quidaxMethods(currency, direction).includes(paymentMethod)
  );
}

/** Every reason the route may not trade; empty when it may. O(1). */
export function quidaxRouteFailures(
  facts: QuidaxRouteFacts,
): QuidaxRouteFailure[] {
  const { direction, paymentMethod, confirmed, limits } = facts;
  const currency = quidaxCurrencyOfCountry(facts.countryCode);
  if (!currency) return ['country-not-supported'];
  const failures: QuidaxRouteFailure[] = [];
  if (!quidaxMethods(currency, direction).includes(paymentMethod))
    failures.push('payment-method-not-supported');
  if (currency.needsConfirmation) {
    for (const kind of Object.values(RouteConfirmation)) {
      if (!confirmed.has(kind)) failures.push(CONFIRMATION_FAILURE[kind]);
    }
  }
  if (
    direction === TradeDirection.BUY &&
    currency.buyLimits === 'route-and-quidax' &&
    readRouteLimits(limits, currency.code) === null
  )
    failures.push('route-limits-missing');
  return failures;
}

/** The route's own limits when they are in `currency`. The database keeps 0 < min <= max. */
export function readRouteLimits(
  limits: QuidaxRouteFacts['limits'],
  currency: string,
): RouteLimits | null {
  const { minAmount, maxAmount } = limits;
  return minAmount &&
    maxAmount &&
    limits.currency?.toUpperCase() === currency.toUpperCase()
    ? { min: minAmount, max: maxAmount }
    : null;
}

/** Of each kind, whether the newest record passed. `records`: oldest first. O(records). */
export function confirmedKinds(
  records: readonly { confirmation: RouteConfirmation; passed: boolean }[],
): Set<RouteConfirmation> {
  const newest = new Map(records.map((r) => [r.confirmation, r.passed]));
  return new Set(
    [...newest].filter(([, passed]) => passed).map(([kind]) => kind),
  );
}
