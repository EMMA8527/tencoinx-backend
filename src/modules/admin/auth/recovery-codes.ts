import { createHash, randomBytes } from 'node:crypto';
import { base32 } from './totp';

export const RECOVERY_CODE_COUNT = 10;
const CODE_BYTES = 10;
/** 16 base32 characters, however they are grouped or cased. */
const CODE = /^[A-Z2-7]{16}$/;

/**
 * Ten one-time codes for an admin who has lost the authenticator, shown once as "ABCD-EFGH-IJKL-MNOP". 80 random bits each,
 * so a plain hash of one cannot be searched, unlike a short code's.
 */
export function newRecoveryCodes(): { codes: string[]; hashes: string[] } {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () =>
    (base32(randomBytes(CODE_BYTES)).match(/.{4}/g) ?? []).join('-'),
  );
  return { codes, hashes: codes.map(hashOf) };
}

const plain = (code: string) => code.replace(/[\s-]/g, '').toUpperCase();
const hashOf = (code: string) =>
  createHash('sha256')
    .update(`admin-recovery:${plain(code)}`)
    .digest('hex');

/** The stored hash of a typed recovery code, or null when it cannot be one. */
export function recoveryCodeHash(typed: string): string | null {
  return CODE.test(plain(typed)) ? hashOf(typed) : null;
}
