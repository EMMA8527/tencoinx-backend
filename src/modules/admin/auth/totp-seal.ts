import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import type { IdentityKeys } from '../../../utils/identity-crypto';

/**
 * How an authenticator secret is stored: AES-256-GCM, `t1.<key id>.<base64url(nonce | ciphertext | tag)>`.
 *
 * The keys are derived (HKDF-SHA256) from IDENTITY_ENCRYPTION_KEYS for this purpose alone: there is one set of keys to keep
 * and to rotate, and still nothing sealed here opens with an ID number's key, nor the other way round. The admin's id is
 * authenticated with it, so a secret copied to another admin's row does not open. Pure.
 */
const FORMAT = 't1';
const CIPHER = 'aes-256-gcm';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const PURPOSE = 'tencoinx admin authenticator secret v1';

export type TotpKeys = {
  readonly currentId: string;
  readonly byId: ReadonlyMap<string, Buffer>;
};

export function totpKeysFrom(
  identity: Pick<IdentityKeys, 'current' | 'byId'>,
): TotpKeys {
  const derive = (key: Buffer) =>
    Buffer.from(hkdfSync('sha256', key, '', PURPOSE, KEY_BYTES));
  return {
    currentId: identity.current.id,
    byId: new Map([...identity.byId].map(([id, key]) => [id, derive(key)])),
  };
}

function keyFor(keys: TotpKeys, id: string): Buffer {
  const key = keys.byId.get(id);
  if (!key) throw new Error('authenticator secret: unknown key');
  return key;
}

const boundTo = (adminId: string) =>
  Buffer.from(`admin_users.totp_secret:${adminId.toLowerCase()}`);

export function sealTotpSecret(
  keys: TotpKeys,
  secret: Buffer,
  adminId: string,
): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(CIPHER, keyFor(keys, keys.currentId), nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(boundTo(adminId));
  const sealed = Buffer.concat([
    nonce,
    cipher.update(secret),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return `${FORMAT}.${keys.currentId}.${sealed.toString('base64url')}`;
}

/** Throws when it does not open; the error never carries the value. */
export function openTotpSecret(
  keys: TotpKeys,
  stored: string,
  adminId: string,
): Buffer {
  const [format, id, body, ...rest] = stored.split('.');
  if (format !== FORMAT || !id || !body || rest.length > 0) {
    throw new Error('authenticator secret: unknown format');
  }
  const sealed = Buffer.from(body, 'base64url');
  if (sealed.length <= NONCE_BYTES + TAG_BYTES) {
    throw new Error('authenticator secret: unknown format');
  }
  const decipher = createDecipheriv(
    CIPHER,
    keyFor(keys, id),
    sealed.subarray(0, NONCE_BYTES),
    { authTagLength: TAG_BYTES },
  );
  decipher.setAAD(boundTo(adminId));
  decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
  try {
    return Buffer.concat([
      decipher.update(sealed.subarray(NONCE_BYTES, -TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    throw new Error('authenticator secret: not authentic');
  }
}

/** Whether a key change has left `stored` under a key that is about to go. */
export function needsReseal(keys: TotpKeys, stored: string): boolean {
  return stored.split('.')[1] !== keys.currentId;
}
