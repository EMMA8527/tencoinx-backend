import {
  type FiatTransaction,
  MissingDepositStatus,
  type MissingWalletDeposit,
  type PendingCharge,
  PendingChargeStatus,
  TransactionMethod,
  TransactionStatus,
  TransactionType,
  type UnmatchedDeposit,
  type UnmatchedDepositReason,
  UnmatchedDepositStatus,
} from '@prisma/client';
import { hasProviderId } from '../../reconciliation/missing-deposit';
import type { ReviewReason } from '../../reconciliation/review';
import { FLUTTERWAVE } from '../../webhook/charge-deposit';

/**
 * What staff may do with an item in the review queue (docs-admin-design.md, section 6). Pure. Two questions decide: which
 * state the row is in (these functions, also asked again under its lock), and whether its reason has a tool at all (the
 * tables, which the compiler keeps complete).
 */

export const REVIEW_SOURCES = [
  'FIAT',
  'CRYPTO',
  'TRADE',
  'UNMATCHED_DEPOSIT',
  'CHARGE',
  'MISSING_DEPOSIT',
] as const;
export type ReviewSource = (typeof REVIEW_SOURCES)[number];
export const REVIEW_PROPOSALS = [
  'CREDIT_DEPOSIT',
  'RETURN_WITHDRAWAL',
  'RECOVER_PAYMENT',
  'CLOSE',
] as const;
export type ReviewProposal = (typeof REVIEW_PROPOSALS)[number];
export type ReviewAction = 'LOOK_AGAIN' | ReviewProposal;

/**
 * For each reason a transaction or a charge is set aside: whether the reconciler may be asked to look at it again.
 * - `again`: an open bank withdrawal or charge. The reconciler asks Flutterwave and settles it by its own rules, or sets it
 *   aside once more.
 * - `final`: the withdrawal has ended, and nothing scans it. Looking again would only hide it.
 * - `crypto`: no tool acts on crypto yet (D-037).
 */
const LOOK_AGAIN: Record<ReviewReason, 'again' | 'final' | 'crypto'> = {
  'no-record-not-a-bank-transfer': 'again',
  'no-record-refund-disabled': 'again',
  // Bank withdrawals and OpenXSwitch withdrawals share these two; the row's source tells them apart.
  'provider-account-unknown': 'again',
  'provider-account-changed': 'again',
  // Also set on mobile money buys.
  'amount-or-currency-mismatch': 'again',
  'transfer-id-points-at-another-reference': 'again',
  // Also set on trades; a charge is the only one of the three that is not crypto.
  'still-open-after-max-attempts': 'again',
  'paid-after-refund': 'final',
  'transaction-not-ours': 'crypto',
  'unknown-provider-status': 'crypto',
  'no-balance-after-max-looks': 'crypto',
  'provider-needs-attention': 'crypto',
  'provider-status-unrecognised': 'crypto',
  'provider-record-mismatch': 'crypto',
  'conflicting-final-status': 'crypto',
  'buy-paid-after-closed': 'crypto',
  'chain-mismatch': 'crypto',
  'record-conflict': 'crypto',
  'sale-failed-after-send': 'crypto',
  'sale-send-conflict': 'crypto',
  'sale-sent-after-failed': 'crypto',
  'provider-not-registered': 'crypto',
};

/**
 * Whether a parked bank deposit can be credited. The credit path's own rules decide (planChargeCredit): `maybe` means its
 * answer can have changed since the deposit was parked. `return`: it cannot, and the money has to go back to the payer, after
 * which the deposit can be closed (B329). `never`: no tool yet.
 */
const CREDITABLE: Record<UnmatchedDepositReason, 'maybe' | 'return' | 'never'> =
  {
    UNKNOWN_CUSTOMER: 'maybe',
    CURRENCY_MISMATCH: 'maybe',
    SETTLED_AMOUNT_MISSING: 'maybe',
    SETTLED_AMOUNT_INVALID: 'maybe',
    AMOUNT_PRECISION: 'maybe',
    // How the money came does not change, and a closed account has no wallet to credit.
    UNSUPPORTED_PAYMENT_TYPE: 'return',
    ACCOUNT_CLOSED: 'return',
    // OpenXSwitch.
    CHAIN_MISMATCH: 'never',
    CHAIN_AMBIGUOUS: 'never',
    CHAIN_UNRESOLVED: 'never',
    RECORD_CONFLICT: 'never',
    // In a wallet already.
    SETTLED_CONFLICT: 'never',
  };

export const OPEN_STATUSES: TransactionStatus[] = [
  TransactionStatus.PENDING,
  TransactionStatus.PROCESSING,
];
const isOpen = (status: TransactionStatus) => OPEN_STATUSES.includes(status);

const mayLookAgain = (reason: string | null): boolean =>
  reason !== null &&
  Object.hasOwn(LOOK_AGAIN, reason) &&
  LOOK_AGAIN[reason as ReviewReason] === 'again';

type FiatState = Pick<
  FiatTransaction,
  'needsReview' | 'reviewReason' | 'type' | 'status' | 'method' | 'provider'
>;

/** Only a row the reconciler scans once the flag is off: an open withdrawal. */
export const fiatMayBeLookedAtAgain = (row: FiatState): boolean =>
  row.needsReview &&
  row.type === TransactionType.WITHDRAW &&
  isOpen(row.status) &&
  mayLookAgain(row.reviewReason);

/** Bank withdrawals still holding the customer's money. Whether Flutterwave allows it is asked when it is proposed. */
export const fiatMayBeReturned = (row: FiatState): boolean =>
  row.needsReview &&
  row.type === TransactionType.WITHDRAW &&
  isOpen(row.status) &&
  row.method === TransactionMethod.BANK_TRANSFER &&
  row.provider === FLUTTERWAVE;

const PAID_AFTER_REFUND = 'paid-after-refund' satisfies ReviewReason;

/** A bank withdrawal we refunded and the bank then paid: the customer has the money twice (B318). */
export const fiatMayBeRecovered = (row: FiatState): boolean =>
  row.needsReview &&
  row.reviewReason === PAID_AFTER_REFUND &&
  row.type === TransactionType.WITHDRAW &&
  row.status === TransactionStatus.FAILED &&
  row.method === TransactionMethod.BANK_TRANSFER &&
  row.provider === FLUTTERWAVE;

/**
 * Ended, so the customer's money is where its status says. An open one still holds it, and one that can be taken back leaves
 * the queue when all of it was.
 */
export const fiatMayBeClosed = (row: FiatState): boolean =>
  row.needsReview && !isOpen(row.status) && !fiatMayBeRecovered(row);

export const chargeMayBeLookedAtAgain = (
  row: Pick<PendingCharge, 'status' | 'provider' | 'reviewReason'>,
): boolean =>
  row.status === PendingChargeStatus.NEEDS_REVIEW &&
  row.provider === FLUTTERWAVE &&
  mayLookAgain(row.reviewReason);

/**
 * Why any crypto deposit the wallet company lists is in the queue: the check could not settle it (wallet-deposit-check). The
 * rows have no reason of their own; what the last look found can be the company's text, and is a fact.
 */
export const MISSING_DEPOSIT_REASON = 'deposit-not-settled';

/**
 * Asking again only makes the check's next look come sooner, so it takes an id to fetch, and a check that is on: while it
 * is off, an item taken out of the queue would be looked at by nobody.
 */
export const missingDepositMayBeLookedAtAgain = (
  row: Pick<MissingWalletDeposit, 'status' | 'providerTransactionId'>,
  checkIsOn: boolean,
): boolean =>
  checkIsOn &&
  row.status === MissingDepositStatus.NEEDS_REVIEW &&
  hasProviderId(row);

/**
 * A listed crypto deposit without an id (B328): nothing can fetch it, so no look can ever settle it. One with an id may still
 * be credited, and is never closed by hand.
 */
export const missingDepositMayBeClosed = (
  row: Pick<MissingWalletDeposit, 'status' | 'providerTransactionId'>,
): boolean =>
  row.status === MissingDepositStatus.NEEDS_REVIEW && !hasProviderId(row);

type DepositState = Pick<
  UnmatchedDeposit,
  'status' | 'provider' | 'reason' | 'providerTransactionId'
>;

const isParkedCharge = (row: DepositState): boolean =>
  row.status === UnmatchedDepositStatus.NEEDS_REVIEW &&
  row.provider === FLUTTERWAVE &&
  /^[1-9]\d{0,15}$/.test(row.providerTransactionId);

/** A bank deposit that can only go back to its payer (B329). CloseReview checks under its lock that this is still so. */
export const depositMayBeClosed = (row: DepositState): boolean =>
  isParkedCharge(row) && CREDITABLE[row.reason] === 'return';

export const depositMayBeCredited = (row: DepositState): boolean =>
  isParkedCharge(row) && CREDITABLE[row.reason] === 'maybe';
