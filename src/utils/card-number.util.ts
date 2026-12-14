const MIN_DIGITS = 13;
const MAX_DIGITS = 19;
export const CARD_REMOVED = '[card number removed]';

/** Groups of digits with at most three spaces, dots or dashes between two, as people write a card number. */
const DIGITS = /\d+(?:[\s.\-‐-―]{1,3}\d+)*/g;

/** The check digit every card number carries. O(digits). */
function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let at = digits.length - 1, double = false; at >= 0; at--) {
    const digit = digits.charCodeAt(at) - 48;
    const value = double ? digit * 2 : digit;
    sum += value > 9 ? value - 9 : value;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * `text` with every card number taken out: 13 to 19 digits that pass the Luhn check, however they are grouped, and also with
 * the expiry date or the CVV typed right behind them. A number is only looked for where a group begins and ends: part of one
 * long reference is not a card. One in ten other numbers of that length passes the check by chance and goes too.
 *
 * O(length): from each group at most 19 digits are read.
 */
export function maskCardNumbers(text: string): string {
  return text.replace(DIGITS, (run) => {
    const groups = [...run.matchAll(/\d+/g)].map(({ 0: digits, index }) => ({
      digits,
      start: index,
      end: index + digits.length,
    }));
    let masked = '';
    let copied = 0;
    for (let first = 0; first < groups.length; ) {
      const last = cardFrom(groups, first);
      if (last === null) {
        first += 1;
        continue;
      }
      masked += run.slice(copied, groups[first].start) + CARD_REMOVED;
      copied = groups[last].end;
      first = last + 1;
    }
    return masked + run.slice(copied);
  });
}

/** The last group of the longest card number that begins with group `first`; null when none does. */
function cardFrom(
  groups: readonly { digits: string }[],
  first: number,
): number | null {
  let digits = '';
  let found: number | null = null;
  for (let last = first; last < groups.length; last++) {
    digits += groups[last].digits;
    if (digits.length > MAX_DIGITS) break;
    if (digits.length >= MIN_DIGITS && passesLuhn(digits)) found = last;
  }
  return found;
}
