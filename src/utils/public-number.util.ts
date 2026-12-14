import { randomBytes } from 'crypto';

/** Without 0, O, 1 and I, which people mix up when they read a number aloud. 32 of them, so five random bits each. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LENGTH = 8;

/**
 * A number people can read out, like "TKT-7KQ2MZ9A". Random, so that it does not tell how many there are: 2^40 of them, and
 * the column's unique index refuses the rare twin.
 */
export function newPublicNumber(prefix: 'TKT' | 'CASE'): string {
  const characters = Array.from(randomBytes(LENGTH), (byte) =>
    ALPHABET.charAt(byte & 31),
  );
  return `${prefix}-${characters.join('')}`;
}
