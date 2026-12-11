export function normalizePhoneNumber(value: string): string {
  const digits = value.replace(/\D/g, '');

  if (digits.startsWith('234') && digits.length === 13) {
    return digits;
  }

  if (digits.startsWith('0') && digits.length === 11) {
    return `234${digits.slice(1)}`;
  }

  if (digits.length === 10) {
    return `234${digits}`;
  }

  return digits;
}

export function isValidNigerianPhone(value: string): boolean {
  return /^234[0-9]{10}$/.test(normalizePhoneNumber(value));
}

/**
 * Calling codes whose national numbers never start with 0, so a 0 typed right after the code is the domestic trunk
 * prefix and not part of the number: Nigeria (+234) and Ghana (+233). The shipped app sends the country's prefix plus
 * what was typed, so "+234" + "08031234567" arrives as "+23408031234567". Côte d'Ivoire (+225) is deliberately absent: its
 * 10-digit numbers have started with 0 since 2021. Senegal (+221) has no trunk prefix. Calling codes are prefix-free, so a
 * number that starts with one of these belongs to that country.
 */
const TRUNK_ZERO_CALLING_CODES: readonly string[] = ['234', '233'];

/** E.164: a country code and number, 7 to 15 digits, never starting with 0. Stored without the "+". */
export const E164_DIGITS_PATTERN = /^[1-9][0-9]{6,14}$/;

/**
 * B166: the one stored form of a phone number, E.164 digits without the "+" ("2348031234567"), or null when `value` is
 * not an international number. Accepts an optional leading "+" and spaces; drops one trunk 0 after +234 or +233 and refuses
 * a second. Idempotent (e164Digits(e164Digits(x)) === e164Digits(x)), so a value can be canonicalised at the boundary and
 * checked again later. The unique index on users.phone relies on every writer using it. Pure, O(length).
 */
export function e164Digits(value: string): string | null {
  const match = /^\+?([0-9]+)$/.exec(value.replace(/\s+/g, ''));
  if (!match) return null;
  let digits = match[1];
  const trunkCode = TRUNK_ZERO_CALLING_CODES.find((code) =>
    digits.startsWith(`${code}0`),
  );
  if (trunkCode !== undefined) {
    digits = `${trunkCode}${digits.slice(trunkCode.length + 1)}`;
  }
  const stillTrunk = TRUNK_ZERO_CALLING_CODES.some((code) =>
    digits.startsWith(`${code}0`),
  );
  return !stillTrunk && E164_DIGITS_PATTERN.test(digits) ? digits : null;
}
