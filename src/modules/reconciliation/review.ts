import type { Prisma } from '@prisma/client';

/**
 * Why a row was taken out of the automatic paths for a person (FiatTransaction / CryptoTransaction /
 * CryptoTradeTransaction.reviewReason, PendingCharge.reviewReason). Shared by the reconciler, the transfer webhook
 * (paid-after-refund, B42), the crypto webhook (unknown status, B41) and the Quidax webhook (B70).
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
  | 'unknown-provider-status'
  /** B79: OpenXSwitch says final, but RECONCILE_NO_BALANCE_MAX_LOOKS looks found no balance line to settle it with. */
  | 'no-balance-after-max-looks'
  /** B70/B73: still not final after RECONCILE_MAX_ATTEMPTS looks. */
  | 'still-open-after-max-attempts'
  /** B70: Quidax says needs_attention (paid, but the payout or the deposit failed on its side). */
  | 'provider-needs-attention'
  /** B70: a status we have no mapping for (or one whose meaning for a buy is undocumented, swap_reversed). */
  | 'provider-status-unrecognised'
  /** B70: the fetched order does not match ours (reference, id, side, currencies or amount). */
  | 'provider-record-mismatch'
  /** B70: Quidax reports a final status other than the final status we already recorded. */
  | 'conflicting-final-status'
  /** B81: OpenXSwitch's transaction names a chain that is not the chain of the wallet it names. */
  | 'chain-mismatch';

type ReviewDb = Pick<
  Prisma.TransactionClient,
  'fiatTransaction' | 'cryptoTransaction' | 'cryptoTradeTransaction'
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

/** As flagFiatForReview, for crypto buy and sell trades (B70). The status is left as it is, so the trade still counts. */
export async function flagTradeForReview(
  db: Pick<Prisma.TransactionClient, 'cryptoTradeTransaction'>,
  id: string,
  reviewReason: ReviewReason,
): Promise<boolean> {
  const { count } = await db.cryptoTradeTransaction.updateMany({
    where: { id, ...flaggableWhere(reviewReason) },
    data: { needsReview: true, reviewReason },
  });
  return count === 1;
}
