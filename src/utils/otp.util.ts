import { randomInt } from 'crypto';

export function generateOtpCode(length = 6): string {
  const max = 10 ** length;
  return randomInt(0, max).toString().padStart(length, '0');
}

export function normalizeOtpCodeInput(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }

  if (typeof value === 'number') {
    return String(value).padStart(6, '0');
  }

  return String(value).trim();
}

export function isValidOtpCodeFormat(code: string): boolean {
  return /^\d{6}$/.test(code);
}

