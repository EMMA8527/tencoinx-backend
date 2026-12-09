import { createHash } from 'crypto';
import type { IFlutterWaveApiKeysConfig } from '../api-key/api-key.service';

export type FlutterWaveKeyMode = 'test' | 'live' | 'unknown';

/** Flutterwave v3 secret keys say their mode: FLWSECK_TEST-... in test mode, FLWSECK-... in live mode. */
export function flutterWaveKeyMode(secretKey: string): FlutterWaveKeyMode {
  if (secretKey.startsWith('FLWSECK_TEST')) return 'test';
  if (secretKey.startsWith('FLWSECK-')) return 'live';
  return 'unknown';
}

/**
 * Which Flutterwave environment and account a request goes to: `<mode>:<16 hex>`, the hex being SHA-256 over the base
 * URL and the secret key. A key belongs to one account in one mode, so a different fingerprint means a lookup may be
 * asking another account (or the other mode) and its "no such transfer" proves nothing about ours.
 *
 * Stored on each payout (FiatTransaction.providerAccount). 64 bits of a hash of a high-entropy key reveal nothing usable
 * about the key, and are plenty to tell a handful of accounts apart. A rotated key reads as a different account, which
 * only sends "no record" rows to a person: the safe direction.
 */
export function flutterWaveAccountFingerprint(
  config: IFlutterWaveApiKeysConfig,
): string {
  const digest = createHash('sha256')
    .update(`${config.baseUrl.trim().toLowerCase()}\n${config.secretKey}`)
    .digest('hex')
    .slice(0, 16);
  return `${flutterWaveKeyMode(config.secretKey)}:${digest}`;
}
