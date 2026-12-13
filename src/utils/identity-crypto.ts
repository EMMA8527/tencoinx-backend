import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';

/**
 * B92: how ID numbers (BVN, NIN, passport...) are stored. Pure: the keys come from identityKeysFromEnv (config). Shared by
 * the app (IdentityVault) and scripts/encrypt-identity-numbers.js, so there is one format.
 *
 * - Encrypted: AES-256-GCM, `v1.<key id>.<base64url(nonce | ciphertext | tag)>`. A fresh random 96-bit nonce each time
 *   (safe for 2^32 numbers per key). The customer and the column are authenticated with it, so a value copied to another
 *   row or column does not open. The key id says which key opens it, so a new key can be added before the old one goes.
 * - Hash: HMAC-SHA256 of type and number under a separate key, `<key id>:<hex>`. An ID number has few enough digits to
 *   try them all against a plain hash; without the key that is useless. It is what uniqueness compares (B86).
 * No error here carries a number, a key or a stored value.
 */

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID = /^[a-z0-9]{1,16}$/;
const CIPHER = 'aes-256-gcm';
const FORMAT = 'v1';

export type IdentityColumn = 'identity_number' | 'nin_number' | 'bvn_number';

export interface IdentityKeys {
  readonly current: { readonly id: string; readonly key: Buffer };
  /** Every key that may open a stored value, the current one included. */
  readonly byId: ReadonlyMap<string, Buffer>;
  readonly hash: { readonly id: string; readonly key: Buffer };
}

export type SealProblem =
  | 'format'
  /** Encrypted with a key this process was not given. */
  | 'unknown-key'
  /** Altered, another customer's or another column's, or a different key under the same id. */
  | 'not-authentic';

/** A stored value that does not open. Holds the reason only. */
export class IdentitySealError extends Error {
  constructor(readonly problem: SealProblem) {
    super(`encrypted ID number: ${problem}`);
    this.name = 'IdentitySealError';
  }
}

function readKey(text: string, name: string): Buffer {
  const key = Buffer.from(text, 'base64');
  // Re-encoding catches what Buffer.from skips silently: a cut value, stray characters, another alphabet.
  if (key.length !== KEY_BYTES || key.toString('base64') !== text) {
    throw new Error(
      `${name}: every key must be ${KEY_BYTES} random bytes in base64 (openssl rand -base64 ${KEY_BYTES})`,
    );
  }
  if (key.every((byte) => byte === key[0])) {
    throw new Error(`${name}: a key of one repeated byte is no key`);
  }
  return key;
}

/**
 * `encryption` is "id:key" or "id:key,id:key": the first encrypts, all of them decrypt. Throws an Error that names the
 * setting and the rule, never the value.
 */
export function readIdentityKeys(settings: {
  encryption: string | undefined;
  hash: string | undefined;
}): IdentityKeys {
  const name = 'IDENTITY_ENCRYPTION_KEYS';
  const hashName = 'IDENTITY_HASH_KEY';
  const encryption = settings.encryption?.trim();
  const hashText = settings.hash?.trim();
  if (!encryption) {
    throw new Error(
      `${name} is not set. ID numbers are stored encrypted: set it to <id>:<base64 key> (see .env.example).`,
    );
  }
  if (!hashText) {
    throw new Error(
      `${hashName} is not set. One ID verifies one account by this key: set it to a base64 key (see .env.example).`,
    );
  }
  const byId = new Map<string, Buffer>();
  let currentId: string | null = null;
  for (const entry of encryption.split(',')) {
    const [id, text, ...rest] = entry.trim().split(':');
    if (!KEY_ID.test(id) || text === undefined || rest.length > 0) {
      throw new Error(
        `${name}: each entry is <id>:<base64 key>, the id 1 to 16 lower-case letters or digits`,
      );
    }
    if (byId.has(id)) throw new Error(`${name}: a key id is used twice`);
    const key = readKey(text, name);
    if ([...byId.values()].some((other) => other.equals(key))) {
      throw new Error(`${name}: two ids have the same key`);
    }
    byId.set(id, key);
    currentId ??= id;
  }
  const current = currentId === null ? undefined : byId.get(currentId);
  if (currentId === null || !current) throw new Error(`${name} holds no key`);
  const hashKey = readKey(hashText, hashName);
  if ([...byId.values()].some((key) => key.equals(hashKey))) {
    throw new Error(`${hashName} must not be one of ${name}`);
  }
  return {
    current: { id: currentId, key: current },
    byId,
    // Derived, not configured: hashes of two different keys can then never pass for one another.
    hash: {
      id: createHmac('sha256', hashKey)
        .update('tencoinx identity hash key id')
        .digest('hex')
        .slice(0, 8),
      key: hashKey,
    },
  };
}

function boundTo(userId: string, column: IdentityColumn): Buffer {
  return Buffer.from(`user_profiles.${column}:${userId.toLowerCase()}`, 'utf8');
}

/** O(length). */
export function encryptIdentityNumber(
  keys: IdentityKeys,
  number: string,
  userId: string,
  column: IdentityColumn,
): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(CIPHER, keys.current.key, nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(boundTo(userId, column));
  const sealed = Buffer.concat([
    nonce,
    cipher.update(number, 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return `${FORMAT}.${keys.current.id}.${sealed.toString('base64url')}`;
}

/** The id of the key that encrypted `stored`, or null when it is not in our format. */
export function sealKeyId(stored: string): string | null {
  const [format, id, body, ...rest] = stored.split('.');
  return format === FORMAT && KEY_ID.test(id ?? '') && body && rest.length === 0
    ? id
    : null;
}

/** The number, or an IdentitySealError. O(length). */
export function decryptIdentityNumber(
  keys: IdentityKeys,
  stored: string,
  userId: string,
  column: IdentityColumn,
): string {
  const id = sealKeyId(stored);
  if (id === null) throw new IdentitySealError('format');
  const key = keys.byId.get(id);
  if (!key) throw new IdentitySealError('unknown-key');
  const sealed = Buffer.from(stored.split('.')[2], 'base64url');
  if (sealed.length <= NONCE_BYTES + TAG_BYTES) {
    throw new IdentitySealError('format');
  }
  const decipher = createDecipheriv(
    CIPHER,
    key,
    sealed.subarray(0, NONCE_BYTES),
    { authTagLength: TAG_BYTES },
  );
  decipher.setAAD(boundTo(userId, column));
  decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
  try {
    return Buffer.concat([
      decipher.update(sealed.subarray(NONCE_BYTES, -TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new IdentitySealError('not-authentic');
  }
}

/**
 * The form two spellings of one ID share: letters and digits only, upper case ("cm-90 123" is "CM90123"). Only for
 * comparing: what is stored and sent is the number as Dojah gave it. '' when nothing is left. O(length).
 */
export function comparableIdNumber(number: string): string {
  return number
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .toUpperCase();
}

/** The keyed hash one ID is unique by. Throws on a number with no letter or digit, which would equal every other such one. */
export function identityHash(
  keys: IdentityKeys,
  type: string,
  number: string,
): string {
  const comparable = comparableIdNumber(number);
  if (!comparable) throw new Error('an ID number with no letter or digit');
  const digest = createHmac('sha256', keys.hash.key)
    .update(`${type.trim().toLowerCase()}:${comparable}`)
    .digest('hex');
  return `${keys.hash.id}:${digest}`;
}
