import { createHash, randomBytes, scrypt, timingSafeEqual } from 'crypto';
import { promisify } from 'util';

const scryptAsync = promisify(scrypt);

export async function hashSecret(value: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = (await scryptAsync(value, salt, 64)) as Buffer;
  return `${salt}:${derived.toString('hex')}`;
}

export async function createPasswordHash(password: string): Promise<string> {
  const passwordHash = await hashSecret(password);
  const valid = await verifySecret(password, passwordHash);
  if (!valid) {
    throw new Error('failed to create valid password hash');
  }
  return passwordHash;
}

export async function verifySecret(
  value: string,
  stored: string,
): Promise<boolean> {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) {
    return false;
  }

  const derived = (await scryptAsync(value, salt, 64)) as Buffer;
  const expected = Buffer.from(hash, 'hex');

  if (derived.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(derived, expected);
}

/** A hash no secret matches, in the shape hashSecret makes, new in each process. */
const DECOY_HASH = `${randomBytes(16).toString('hex')}:${randomBytes(64).toString('hex')}`;

/**
 * verifySecret for a secret that may not exist (no such account, no code sent): false, after the same hashing, so the time
 * taken does not say which it was (B258).
 */
export async function verifySecretOrDecoy(
  value: string,
  stored: string | null | undefined,
): Promise<boolean> {
  const matches = await verifySecret(value, stored ?? DECOY_HASH);
  return Boolean(stored) && matches;
}

export function createSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const UID_PREFIX = 'TCX';
const UID_RANDOM_LENGTH = 10;

export function generateUserUid(): string {
  const randomPart = randomBytes(Math.ceil(UID_RANDOM_LENGTH / 2))
    .toString('hex')
    .slice(0, UID_RANDOM_LENGTH)
    .toUpperCase();

  return `${UID_PREFIX}${randomPart}`;
}
