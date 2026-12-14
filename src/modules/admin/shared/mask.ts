import { maskPersonalText } from '../../../utils/text.util';

/**
 * Personal data as an admin sees it without customers:view_private (docs-admin-design.md, section 2, rule 10): enough to
 * tell two customers apart while talking to one, not enough to write to them.
 */

/** "a***@gmail.com". The length of what is hidden is not shown. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

/** "+234****6789" from stored E.164 digits; only the last four when the number is too short to show both ends. */
export function maskPhone(digits: string | null): string | null {
  if (!digits) return null;
  return digits.length >= 10
    ? `+${digits.slice(0, 3)}****${digits.slice(-4)}`
    : `****${digits.length > 6 ? digits.slice(-2) : ''}`;
}

/** "****6789"; nothing of a number so short that four digits would be most of it. */
export function maskAccount(number: string): string {
  const trimmed = number.trim();
  return trimmed.length >= 8 ? `****${trimmed.slice(-4)}` : '****';
}

/** "TXYZ12****9kLm" */
export function maskAddress(address: string | null): string | null {
  if (!address) return null;
  return address.length > 16
    ? `${address.slice(0, 6)}****${address.slice(-4)}`
    : '****';
}

const LONG_WORD = /[A-Za-z0-9]{24,}/g;

/** Free text written for the customer or by a provider: emails, long numbers and wallet addresses are taken out. */
export function maskFreeText(text: string): string {
  return maskPersonalText(
    text.replace(LONG_WORD, (word) => maskAddress(word) ?? ''),
  );
}
