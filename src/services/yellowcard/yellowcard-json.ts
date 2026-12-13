import { Prisma } from '@prisma/client';

/**
 * Yellow Card sends and takes amounts as JSON numbers. JSON.parse turns those into doubles, which hold about 16 digits,
 * so an amount is never read that way and never written without a check.
 *
 * Reading: every number becomes a JsonNumber holding the digits exactly as they arrived (the `source` JSON.parse gives a
 * reviver, Node 21 and later). Limits: at most MAX_INTEGER_DIGITS before the point and MAX_DECIMALS after it; anything
 * outside is refused, not cut. That is wider than our crypto columns, Decimal(38,18): whoever stores a value must still
 * check that it fits.
 *
 * Writing: jsonAmount. The double nearest to the amount is used only when its shortest form, which is what
 * JSON.stringify writes and what Yellow Card's own JSON.parse reads back, is exactly the amount. Every amount of up to
 * 15 significant digits passes, some of 16 or 17 do, and the rest are refused.
 */
export class JsonNumber {
  constructor(readonly source: string) {}
}

const MAX_INTEGER_DIGITS = 20;
const MAX_DECIMALS = 40;
/** Longer than any amount inside the limits; bounds the work before the digits are looked at. */
const MAX_NUMBER_LENGTH = 80;
const JSON_NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/;

function keepDigits(
  _key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  if (typeof value !== 'number') return value;
  // Never fall back to the double: that is the loss this file exists to prevent.
  if (context?.source === undefined) {
    throw new Error('This Node version cannot read JSON numbers exactly');
  }
  return new JsonNumber(context.source);
}

/** Parsed JSON in which every number is a JsonNumber. Throws on text that is not JSON. O(length). */
export function parseExactJson(text: string): unknown {
  return JSON.parse(text, keepDigits) as unknown;
}

/** False on Node 20 and older. Checked before a request is sent, so an order is never placed whose answer is unreadable. */
export const CAN_READ_EXACT_JSON = ((): boolean => {
  try {
    const parsed = parseExactJson('0.10');
    return parsed instanceof JsonNumber && parsed.source === '0.10';
  } catch {
    return false;
  }
})();

/** The number's exact value, or null when it is outside the limits above. O(digits). */
export function exactDecimal(number: JsonNumber): Prisma.Decimal | null {
  const { source } = number;
  if (source.length > MAX_NUMBER_LENGTH || !JSON_NUMBER.test(source)) {
    return null;
  }
  // The constructor keeps every digit; only Decimal arithmetic rounds.
  const value = new Prisma.Decimal(source);
  return value.e < MAX_INTEGER_DIGITS && value.decimalPlaces() <= MAX_DECIMALS
    ? value
    : null;
}

/** `amount` as a number that JSON.stringify writes exactly, or null when a double cannot hold it. O(digits). */
export function jsonAmount(amount: Prisma.Decimal): number | null {
  if (!amount.isFinite()) return null;
  const double = Number(amount.toString());
  return Number.isFinite(double) &&
    new Prisma.Decimal(String(double)).equals(amount)
    ? double
    : null;
}
