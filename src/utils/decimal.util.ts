import { Prisma } from '@prisma/client';

/**
 * Money is stored as Decimal and returned by the API as strings. Never rely on Decimal's own toString / toJSON: it drops
 * trailing zeros ("5000") and switches to exponents for small crypto amounts ("1e-8"), which clients do not expect.
 */

/** Fiat wallet amount with two decimals, e.g. "5000.00". */
export function fiatString(value: Prisma.Decimal): string {
  return value.toFixed(2);
}

/** Exact plain decimal without an exponent, e.g. "0.00000001", padded to at least `minDecimals` places. */
export function decimalString(value: Prisma.Decimal, minDecimals = 0): string {
  return value.toFixed(Math.max(minDecimals, value.decimalPlaces()));
}

/**
 * Parses an amount from a provider or a user; null when it is not a finite number.
 * Use it for provider values saved after money has moved: a value the database rejects would lose the whole record.
 */
export function parseDecimal(value: unknown): Prisma.Decimal | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  try {
    const parsed = new Prisma.Decimal(
      typeof value === 'string' ? value.trim() : value,
    );
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

/** Parses a fiat amount and rounds it to two decimals, half up; null when it is not a finite number. */
export function parseFiat(value: unknown): Prisma.Decimal | null {
  return (
    parseDecimal(value)?.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) ??
    null
  );
}

/** `percent` of a fiat amount, rounded to two decimals, half up. */
export function fiatPercentage(
  amount: Prisma.Decimal,
  percent: number,
): Prisma.Decimal {
  return amount
    .times(percent)
    .dividedBy(100)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}
