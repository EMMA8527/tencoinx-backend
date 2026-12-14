import { randomInt } from 'node:crypto';

const MONEY_SCALE = 2;

export function parseMoney(value: string | number): number {
  const num = typeof value === 'number' ? value : Number.parseFloat(value);
  if (!Number.isFinite(num)) {
    return 0;
  }
  return Math.round(num * 10 ** MONEY_SCALE) / 10 ** MONEY_SCALE;
}

export function formatMoney(value: number): string {
  return value.toFixed(MONEY_SCALE);
}

export function maskAccountNumber(accountNumber: string): string {
  const trimmed = accountNumber.trim();
  if (trimmed.length <= 4) {
    return trimmed;
  }
  return `****${trimmed.slice(-4)}`;
}

export function maskPhoneNumber(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 4) {
    return phone;
  }
  const visible = digits.slice(-4);
  return `${phone.slice(0, Math.max(0, phone.length - 4))}${visible.replace(/./g, '*')}`;
}

const REFERENCE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const REFERENCE_RANDOM_LENGTH = 6;

/** "<prefix>-<time>-<6 characters>". The last part is from a secure source (B301): a reference seen must not give the next. */
export function generateReference(prefix: string): string {
  const stamp = Date.now().toString(36).toUpperCase();
  const random = Array.from(
    { length: REFERENCE_RANDOM_LENGTH },
    () => REFERENCE_ALPHABET[randomInt(REFERENCE_ALPHABET.length)],
  ).join('');
  return `${prefix}-${stamp}-${random}`;
}
