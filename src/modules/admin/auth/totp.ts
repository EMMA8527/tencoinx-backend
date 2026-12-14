import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * One-time codes from an authenticator app: HOTP (RFC 4226) over 30-second steps (TOTP, RFC 6238), SHA-1 and 6 digits, the
 * settings every app supports. Pure.
 */
const STEP_SECONDS = 30;
const DIGITS = 6;
/** RFC 4226 asks for at least 128 bits and recommends 160. */
const SECRET_BYTES = 20;
/** Steps a phone's clock may be off, each way. */
const DRIFT_STEPS = 1;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const TOTP_CODE = /^[0-9]{6}$/;

export const newTotpSecret = (): Buffer => randomBytes(SECRET_BYTES);

/** RFC 4648 base32 without padding, as authenticator apps read a secret. O(bytes). */
export function base32(bytes: Uint8Array): string {
  let text = '';
  let held = 0;
  let bits = 0;
  for (const byte of bytes) {
    held = (held << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += BASE32[(held >>> bits) & 31];
      held &= (1 << bits) - 1;
    }
  }
  return bits > 0 ? text + BASE32[(held << (5 - bits)) & 31] : text;
}

/** RFC 4226, section 5.3. `digits` is for the RFCs' own test vectors. */
export function hotp(
  secret: Uint8Array,
  counter: number,
  digits = DIGITS,
): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(message).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const number = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(number % 10 ** digits).padStart(digits, '0');
}

export const totpStep = (now: Date): number =>
  Math.floor(now.getTime() / 1000 / STEP_SECONDS);

/**
 * The step `code` belongs to, or null when it is wrong or its step is not after `lastStep`, the last one taken (RFC 6238,
 * section 5.2: a code is accepted once). Every step is compared, so the time taken does not say which one matched. The
 * caller must store the step in the same transaction, under the admin's row lock.
 */
export function matchTotp(
  secret: Uint8Array,
  code: string,
  now: Date,
  lastStep: number | null,
): number | null {
  if (!TOTP_CODE.test(code)) return null;
  const given = Buffer.from(code);
  const current = totpStep(now);
  let matched: number | null = null;
  for (
    let step = current - DRIFT_STEPS;
    step <= current + DRIFT_STEPS;
    step++
  ) {
    const equal = timingSafeEqual(Buffer.from(hotp(secret, step)), given);
    if (equal && (lastStep === null || step > lastStep)) matched ??= step;
  }
  return matched;
}

/** What the QR code of a new authenticator holds. */
export function otpauthUrl(secret: string, account: string): string {
  const issuer = 'TENCOINX Admin';
  const query = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  });
  // Some apps show a "+" as it is, so spaces go as %20.
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?${query.toString().replaceAll('+', '%20')}`;
}
