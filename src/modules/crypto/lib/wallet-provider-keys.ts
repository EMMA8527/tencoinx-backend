import { createHash } from 'node:crypto';
import { WalletProviderId } from '@prisma/client';
import { canonicalChain } from './chains';

/** Each company's name for logs, stored notes and the admin. */
export const WALLET_PROVIDER_NAMES: Record<WalletProviderId, string> = {
  OPENXSWITCH: 'OpenXSwitch',
};

/**
 * The names we give a wallet company's work in places that outlive a deploy: its idempotency keys, its locks and its rows
 * in unmatched_deposits. OpenXSwitch's were chosen when it was the only one and may never change: another key would make
 * OpenXSwitch create a second wallet, and another lock or row name would let a deposit be settled twice. Every other
 * company's carry its id, so nothing of two companies can ever meet.
 */
const namesOf = (provider: WalletProviderId) =>
  (provider as string) === WalletProviderId.OPENXSWITCH
    ? {
        walletKey: 'tcx:crypto-wallet',
        depositLock: 'oxs-deposit',
        suspense: 'openXSwitch',
      }
    : {
        walletKey: `tcx:crypto-wallet:${provider as string}`,
        depositLock: `wallet-deposit:${provider as string}`,
        suspense: provider as string,
      };

/**
 * The idempotency key a company is sent for a customer's wallet on a chain (B74): the same for every request, so a retry
 * or a race on another instance gets the wallet already made, never a second one. `chain` is the stored chain (B83/L3),
 * so "Tron", "TRON" and "tron" give one key. UUID-shaped (version nibble 5, RFC 4122 variant) from SHA-256, since
 * OpenXSwitch's examples use UUIDs. Pure.
 */
export function walletIdempotencyKey(
  provider: WalletProviderId,
  userId: string,
  chain: string,
): string {
  const hex = createHash('sha256')
    .update(`${namesOf(provider).walletKey}:${userId}:${canonicalChain(chain)}`)
    .digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The advisory lock that settling, parking and flagging one deposit take (row-locks.util.ts has the lock order). */
export const depositLockKey = (
  provider: WalletProviderId,
  providerTransactionId: string,
): string => `${namesOf(provider).depositLock}:${providerTransactionId}`;

/** UnmatchedDeposit.provider for a company's deposits. */
export const suspenseProvider = (provider: WalletProviderId): string =>
  namesOf(provider).suspense;
