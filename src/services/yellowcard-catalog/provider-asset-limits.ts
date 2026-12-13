import { Prisma } from '@prisma/client';
import type { CryptoChannel } from '../yellowcard/yellowcard.types';

/**
 * provider_assets.limits: a coin's own limits per local currency. Amounts are exact text ("1000.5"), because a JSON number
 * would lose digits. A side that is missing was not stated; a max of "0" means no maximum.
 */
export type AssetLimits = {
  buy: Record<string, StoredRange>;
  sell: Record<string, StoredRange>;
};
type StoredRange = { min?: string; max?: string };

export interface StatedRange {
  readonly min: Prisma.Decimal | null;
  readonly max: Prisma.Decimal | null;
}

const PLAIN_AMOUNT = /^\d{1,20}(?:\.\d{1,40})?$/;

/** O(currencies). */
export function writeAssetLimits(coin: CryptoChannel): AssetLimits {
  const side = (
    mins: ReadonlyMap<string, Prisma.Decimal>,
    maxes: ReadonlyMap<string, Prisma.Decimal>,
  ) =>
    Object.fromEntries(
      [...new Set([...mins.keys(), ...maxes.keys()])].map((currency) => {
        const min = mins.get(currency)?.toFixed();
        const max = maxes.get(currency)?.toFixed();
        return [
          currency,
          {
            ...(min === undefined ? {} : { min }),
            ...(max === undefined ? {} : { max }),
          },
        ];
      }),
    );
  return {
    buy: side(coin.buyMin, coin.buyMax),
    sell: side(coin.sellMin, coin.sellMax),
  };
}

/**
 * The coin's limits for one side and currency: null when none are stated, 'unreadable' when the stored JSON is not what
 * writeAssetLimits writes (treat the coin as not tradeable). Pure, O(1).
 */
export function readAssetLimits(
  stored: Prisma.JsonValue,
  side: 'buy' | 'sell',
  currency: string,
): StatedRange | null | 'unreadable' {
  const ranges = field(stored, side);
  if (!isObject(ranges)) return 'unreadable';
  const range = field(ranges, currency);
  if (range === undefined) return null;
  if (!isObject(range)) return 'unreadable';
  const min = amount(field(range, 'min'));
  const max = amount(field(range, 'max'));
  return min === 'unreadable' || max === 'unreadable'
    ? 'unreadable'
    : { min, max };
}

function isObject(value: unknown): value is Prisma.JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name)
    ? value[name]
    : undefined;
}

function amount(value: unknown): Prisma.Decimal | null | 'unreadable' {
  if (value === undefined) return null;
  return typeof value === 'string' && PLAIN_AMOUNT.test(value)
    ? new Prisma.Decimal(value)
    : 'unreadable';
}
