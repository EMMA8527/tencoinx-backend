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

/**
 * Reasons that replace whatever the row was flagged with (L2). `paid-after-refund` means the customer already holds the
 * money twice: an earlier, milder reason (say `no-record-refund-disabled`) must not hide it from the person reviewing.
 */
const OVERRIDING_REASONS: ReadonlySet<ReviewReason> = new Set([
  'paid-after-refund',
]);

/** Which rows a flag with this reason may write: unflagged rows, plus, for an overriding reason, rows flagged otherwise. */
function flaggableWhere(reviewReason: ReviewReason) {
  return OVERRIDING_REASONS.has(reviewReason)
    ? {
        OR: [
          { needsReview: false },
          { reviewReason: null },
          { reviewReason: { not: reviewReason } },
        ],
      }
    : { needsReview: false };
}

/**
 * Sets the flag once. True when this call set it (or replaced a lesser reason with an overriding one); false when it was
 * already set (with this reason, for an overriding one) or the row is gone.
 */
export async function flagFiatForReview(
  db: ReviewDb,
  id: string,
  reviewReason: ReviewReason,
): Promise<boolean> {
  const { count } = await db.fiatTransaction.updateMany({
    where: { id, ...flaggableWhere(reviewReason) },
    data: { needsReview: true, reviewReason },
  });
  return count === 1;
}

/** As flagFiatForReview, for crypto rows. */
export async function flagCryptoForReview(
  db: ReviewDb,
  id: string,
  reviewReason: ReviewReason,
): Promise<boolean> {
  const { count } = await db.cryptoTransaction.updateMany({
    where: { id, ...flaggableWhere(reviewReason) },
    data: { needsReview: true, reviewReason },
  });
  return count === 1;
}
