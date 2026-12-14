import { createHash, randomBytes } from 'node:crypto';

/**
 * A reference derived from the customer's idempotency key: the same customer, side and key always give the same one. It
 * names the trade (transactionGroupReference), and for a buy without a stored quote also the order.
 */
export function merchantReference(
  userId: string,
  type: 'buy' | 'sell',
  idempotencyKey: string,
): string {
  const digest = createHash('sha256')
    .update(`${userId}:${type}:${idempotencyKey}`)
    .digest('hex')
    .slice(0, 32);
  return `tcx-${type}-${digest}`;
}

/**
 * F2: one order reference per sale attempt, never derived from the customer's key: 128 random bits, in the same
 * `tcx-sell-` + 32 hex shape as before, so nothing that reads the stored reference changes.
 */
export function freshSaleMerchantReference(): string {
  return `tcx-sell-${randomBytes(16).toString('hex')}`;
}

/** As freshSaleMerchantReference, for a buy paid by mobile money. */
export function freshBuyMerchantReference(): string {
  return `tcx-buy-${randomBytes(16).toString('hex')}`;
}
