/**
 * Decimals of each currency we may serve (ISO 4217). In code, not a setting: it is a fact about the currency, and a wrong
 * value would misplace money. Yellow Card may accept fewer for some (docs-yellowcard-design.md 12, question 14).
 */
const DECIMALS: ReadonlyMap<string, 0 | 2> = new Map([
  ['BWP', 2],
  ['CDF', 2],
  ['ETB', 2],
  ['GHS', 2],
  ['KES', 2],
  ['MWK', 2],
  ['NGN', 2],
  ['RWF', 0],
  ['TZS', 2],
  ['UGX', 0],
  ['USD', 2],
  ['XAF', 0],
  ['XOF', 0],
  ['ZAR', 2],
  ['ZMW', 2],
]);

/** How many decimals an amount in `currency` (upper case) may have; null for a currency we do not know. O(1). */
export function currencyDecimals(currency: string): 0 | 2 | null {
  return DECIMALS.get(currency) ?? null;
}
