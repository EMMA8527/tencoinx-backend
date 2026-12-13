import { Prisma } from '@prisma/client';
import type { Rate } from '../yellowcard/yellowcard.types';

/**
 * Which of Yellow Card's rates becomes our one stored rate for a currency, and whether it may replace the stored one
 * (YC3, B229, B217). Pure.
 */

/** Both sides, exactly as sent: which one is higher is not settled (B230), so nothing here swaps or compares them by role. */
export interface RatePair {
  readonly buy: Prisma.Decimal;
  readonly sell: Prisma.Decimal;
}

/** Local units per 1 USD. Wide enough for every currency we could serve; it only catches nonsense and a lost point. */
const LOWEST_RATE = new Prisma.Decimal('0.01');
const HIGHEST_RATE = new Prisma.Decimal('1000000');
/** exchange_rates holds 18 decimals; a longer number would be rounded by the database, so it is refused. */
const MAX_STORED_DECIMALS = 18;

/**
 * A side may move this far from the stored one without a second look. Daily moves of these currencies are a few per cent at
 * most, so 10% between syncs is either a fault (a lost digit, another currency's rate, sandbox data) or a devaluation.
 * Devaluations are real (Nigeria and Malawi lost over 30% in a day in 2023), hence the hold below and not a refusal.
 */
const MAX_JUMP = new Prisma.Decimal('0.1');
/** The two sides of one quote may differ this much before the quote itself is doubted. */
const MAX_SPREAD = new Prisma.Decimal('0.2');

/**
 * The way out for a genuine move: Yellow Card has quoted the new level in this many syncs in a row, over this long. A fault
 * rarely outlives an hour, and nothing that moves money waits for this table (NOTES, "Who reads exchange_rates").
 */
export const HOLD_MIN_SIGHTINGS = 3;
export const HOLD_MIN_MS = 60 * 60 * 1000;

/**
 * The rate to store for `currency`. Several countries can share one (XOF, XAF), and Yellow Card quotes one per country:
 * 1. the country the stored rate is for, while it is still quoted, so the rate does not jump between countries' spreads;
 * 2. else the first by country code among the countries we serve in that currency;
 * 3. else the first by country code of any.
 * Rates outside the bounds, with a side of 0 (which means "no price"), or too fine to store are skipped. Null: none left.
 * O(rates).
 */
export function chooseRate(
  rates: readonly Rate[],
  wanted: {
    currency: string;
    countries: ReadonlySet<string>;
    storedLocale: string | null;
  },
): Rate | null {
  const preference = ({ locale }: Rate): number => {
    if (locale !== null && locale === wanted.storedLocale) return 0;
    return locale !== null && wanted.countries.has(locale) ? 1 : 2;
  };
  let best: Rate | null = null;
  for (const rate of rates) {
    if (rate.code !== wanted.currency || !isUsable(rate)) continue;
    if (
      best === null ||
      preference(rate) < preference(best) ||
      (preference(rate) === preference(best) &&
        (rate.locale ?? '') < (best.locale ?? ''))
    ) {
      best = rate;
    }
  }
  return best;
}

function isUsable({ buy, sell }: RatePair): boolean {
  return [buy, sell].every(
    (side) =>
      side.gte(LOWEST_RATE) &&
      side.lte(HIGHEST_RATE) &&
      side.decimalPlaces() <= MAX_STORED_DECIMALS,
  );
}

export interface Hold extends RatePair {
  readonly firstSeenAt: Date;
  readonly timesSeen: number;
}

export type RateDecision =
  | { kind: 'accept'; afterHold: boolean }
  | { kind: 'hold'; firstSeenAt: Date; timesSeen: number };

/**
 * Whether `next` may replace `stored` now. A quote far from the stored one, or with its sides far apart, is held until it
 * has been seen HOLD_MIN_SIGHTINGS times in a row over HOLD_MIN_MS. "In a row" means each sighting is near the one before,
 * so a price still moving keeps its place, while a quote back near the stored rate ends the hold. O(1).
 */
export function decideRate(input: {
  next: RatePair;
  stored: RatePair | null;
  held: Hold | null;
  now: Date;
}): RateDecision {
  const { next, stored, held, now } = input;
  const plausible =
    (stored === null || isNear(next, stored)) &&
    apart(next.buy, next.sell).lte(MAX_SPREAD);
  if (plausible) return { kind: 'accept', afterHold: false };

  const sameLevel = held !== null && isNear(next, held);
  const firstSeenAt = sameLevel ? held.firstSeenAt : now;
  const timesSeen = sameLevel ? held.timesSeen + 1 : 1;
  return timesSeen >= HOLD_MIN_SIGHTINGS &&
    now.getTime() - firstSeenAt.getTime() >= HOLD_MIN_MS
    ? { kind: 'accept', afterHold: true }
    : { kind: 'hold', firstSeenAt, timesSeen };
}

function isNear(a: RatePair, b: RatePair): boolean {
  return (
    apart(a.buy, b.buy).lte(MAX_JUMP) && apart(a.sell, b.sell).lte(MAX_JUMP)
  );
}

/** How far apart two positive amounts are, as a share of the larger: the same either way round. */
function apart(a: Prisma.Decimal, b: Prisma.Decimal): Prisma.Decimal {
  return a.minus(b).abs().dividedBy(Prisma.Decimal.max(a, b));
}
