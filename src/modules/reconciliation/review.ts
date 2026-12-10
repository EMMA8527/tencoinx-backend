import type { Prisma } from '@prisma/client';

/**
 * Why a withdrawal was taken out of the automatic paths for a person (FiatTransaction/CryptoTransaction.reviewReason).
 * Shared by the reconciler, the transfer webhook (paid-after-refund, B42) and the crypto webhook (unknown status, B41).
 */
export type ReviewReason =
  | 'no-record-not-a-bank-transfer'
  | 'no-record-refund-disabled'
  | 'provider-account-unknown'
  | 'provider-account-changed'
  | 'amount-or-currency-mismatch'
  | 'transfer-id-points-at-another-reference'
  | 'paid-after-refund'
  | 'transaction-not-ours'
  | 'unknown-provider-status';

type ReviewDb = Pick<
  Prisma.TransactionClient,
  'fiatTransaction' | 'cryptoTransaction'
>;

/** Sets the flag once. True when this call set it; false when it was already set (or the row is gone). */
export async function flagFiatForReview(
  db: ReviewDb,
  id: string,
  reviewReason: ReviewReason,
): Promise<boolean> {
  const { count } = await db.fiatTransaction.updateMany({
    where: { id, needsReview: false },
    data: { needsReview: true, reviewReason },
  });
  return count === 1;
}

/** Sets the flag once. True when this call set it; false when it was already set (or the row is gone). */
export async function flagCryptoForReview(
  db: ReviewDb,
  id: string,
  reviewReason: ReviewReason,
): Promise<boolean> {
  const { count } = await db.cryptoTransaction.updateMany({
    where: { id, needsReview: false },
    data: { needsReview: true, reviewReason },
  });
  return count === 1;
}
