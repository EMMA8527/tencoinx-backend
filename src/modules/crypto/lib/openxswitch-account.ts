import { createHash } from 'crypto';

/**
 * Which OpenXSwitch account a request goes to: `unknown:<16 hex>`, the hex being SHA-256 over the base URL and the API key
 * (B62, the crypto twin of flutterwave-account.ts). The prefix keeps the fiat format `<mode>:<hex>`; OpenXSwitch documents no
 * key prefix that tells testnet from mainnet (docs.openxswitch.com/platform/testnet-vs-mainnet), so the mode is always
 * `unknown` rather than a guess.
 *
 * Stored on each crypto withdrawal before it is sent (CryptoTransaction.providerAccount). 64 bits of a hash of a
 * high-entropy key reveal nothing usable about it. A rotated key reads as another account, which only sends "no record"
 * rows to a person: the safe direction.
 */
export function openXSwitchAccountFingerprint(
  baseUrl: string,
  apiKey: string,
): string {
  const digest = createHash('sha256')
    .update(`${baseUrl.trim().toLowerCase()}\n${apiKey}`)
    .digest('hex')
    .slice(0, 16);
  return `unknown:${digest}`;
}
