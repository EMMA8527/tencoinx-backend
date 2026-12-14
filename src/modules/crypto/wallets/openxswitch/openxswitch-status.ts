import {
  CRYPTO_TX_STATUS,
  type CryptoTxStatus,
} from '../../lib/crypto-wallet-lock';

/**
 * What an OpenXSwitch transaction status means for us (B41). The one table for the webhook and the reconciler.
 *
 * OpenXSwitch documents `pending` (OpenAPI example), `queued`, `success` and `failed` (webhook methods and its SDK types),
 * not a full list. Every status we have seen or that is named as final in the brief maps to an outcome:
 * - open (`pending`): nothing to do yet; the hold stays.
 * - `success`: completed.
 * - `failed`: final, nothing left the wallet; the hold is released. Cancelled, rejected and expired are final failures.
 * Anything else is `unknown`: never acted on, and our withdrawal is flagged for a person instead of answering 400 forever.
 */
export type OpenXSwitchStatus = CryptoTxStatus | 'unknown';

const KNOWN_STATUSES = {
  queued: CRYPTO_TX_STATUS.PENDING,
  pending: CRYPTO_TX_STATUS.PENDING,
  success: CRYPTO_TX_STATUS.SUCCESS,
  failed: CRYPTO_TX_STATUS.FAILED,
  cancelled: CRYPTO_TX_STATUS.FAILED,
  canceled: CRYPTO_TX_STATUS.FAILED,
  rejected: CRYPTO_TX_STATUS.FAILED,
  expired: CRYPTO_TX_STATUS.FAILED,
} as const satisfies Record<string, CryptoTxStatus>;

type KnownStatus = keyof typeof KNOWN_STATUSES;

function isKnownStatus(value: string): value is KnownStatus {
  return Object.hasOwn(KNOWN_STATUSES, value);
}

/** O(1). Case and surrounding space are ignored; a missing status is unknown. */
export function classifyOpenXSwitchStatus(
  raw: string | null | undefined,
): OpenXSwitchStatus {
  const status = raw?.trim().toLowerCase() ?? '';
  return isKnownStatus(status) ? KNOWN_STATUSES[status] : 'unknown';
}
