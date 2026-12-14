import { type Prisma, TransactionStatus } from '@prisma/client';
import { CRYPTO_TX_STATUS } from '../crypto/lib/crypto-wallet-lock';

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
  /** A mobile money buy we had closed as unpaid or failed, whose payment Quidax then reports as received. */
  | 'buy-paid-after-closed'
  /** B81: OpenXSwitch's transaction names a chain that is not the chain of the wallet it names. */
  | 'chain-mismatch'
  /**
   * B2.3 F3: OpenXSwitch now reports a deposit we already hold on another of the customer's wallets, or in another
   * token. Never lifted automatically (unlike chain-mismatch): two verified answers disagree, so a person decides.
   */
  | 'record-conflict'
  /**
   * B26: Quidax ended a sale without paying out (failed, abandoned, cancelled, expired) after the customer's crypto left
   * for its deposit address. A person makes sure Quidax returns the crypto.
   */
  | 'sale-failed-after-send'
  /** B26: OpenXSwitch says the sale's send failed, but Quidax already reported the crypto as received. */
  | 'sale-send-conflict'
  /**
   * B26.1 F1: OpenXSwitch verified the sale's send as sent after the sale had been failed. The crypto left for Quidax.
   * Overriding: whatever the sale was flagged with before, this is what a person must see first. The sale requery keeps
   * looking at a sale flagged this way while it is open (withdrawal-reconciler.service.ts).
   */
  | 'sale-sent-after-failed'
  /** YC1: an open trade's provider is not registered in this build, so nothing can look its order up. */
  | 'provider-not-registered';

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
  // B2.3 F3: replaces chain-mismatch, which a later matching delivery lifts automatically; a record conflict must not be.
  'record-conflict',
  // B26.1 F1: the customer was told the sale failed, and the crypto has since left.
  'sale-sent-after-failed',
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
    where: {
      id,
      ...stillRefunded(reviewReason),
      ...flaggableWhere(reviewReason),
    },
    data: { needsReview: true, reviewReason },
  });
  return count === 1;
}

/**
 * `paid-after-refund` is about a row that is FAILED, checked in the same UPDATE: what saw it so a moment ago must not flag a
 * withdrawal whose money was taken back meanwhile (B318), which is COMPLETED.
 */
function stillRefunded(reviewReason: ReviewReason) {
  return reviewReason === 'paid-after-refund'
    ? { status: TransactionStatus.FAILED }
    : {};
}

/**
 * Flags a withdrawal we refunded and Flutterwave then paid (B42), and notes the transfer it paid: that one proves what is
 * owed (admin/reviews/recover-payment.ts), and may be another try than the one that failed. True when this call changed the
 * row.
 */
export async function flagPaidAfterRefund(
  db: Pick<Prisma.TransactionClient, 'fiatTransaction'>,
  id: string,
  transferId: number,
): Promise<boolean> {
  const reviewReason = 'paid-after-refund' satisfies ReviewReason;
  const providerTransactionId = String(transferId);
  const { count } = await db.fiatTransaction.updateMany({
    where: {
      id,
      ...stillRefunded(reviewReason),
      OR: [
        flaggableWhere(reviewReason),
        { providerTransactionId: null },
        { providerTransactionId: { not: providerTransactionId } },
      ],
    },
    data: { needsReview: true, reviewReason, providerTransactionId },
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

/**
 * As flagCryptoForReview, but never on a settled row (status success), checked in the same UPDATE (B2.3 F2). A settled
 * deposit flagged for review would leave the customer's history while its credit stands, so a late or racing delivery
 * that disagrees with it is logged instead. Postgres re-checks the WHERE on a row a concurrent settlement just changed,
 * so this cannot flag a row that settles while it waits. A null status (rows from before the column was filled) is not
 * settled.
 */
export async function flagUnsettledCryptoForReview(
  db: Pick<Prisma.TransactionClient, 'cryptoTransaction'>,
  id: string,
  reviewReason: ReviewReason,
): Promise<boolean> {
  const { count } = await db.cryptoTransaction.updateMany({
    where: {
      id,
      ...flaggableWhere(reviewReason),
      AND: [
        {
          OR: [{ status: null }, { status: { not: CRYPTO_TX_STATUS.SUCCESS } }],
        },
      ],
    },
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
