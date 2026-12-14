import {
  type CryptoTradeTransaction,
  type MobileMoneyCharge,
  MobileMoneyChargeState as State,
  PaymentMethodType,
  type Prisma,
  TransactionStatus,
} from '@prisma/client';
import type { ChargeRefusal } from '../../../services/quidax/quidax-mobile-money';
import { parseDecimal } from '../../../utils/decimal.util';

/**
 * The payment of a buy by mobile money: the operator is asked for the money, and the customer approves on their phone or
 * sends us a code. Asking can charge the customer, so:
 *
 * Invariants
 * - The trade and its charge row are committed before anything is asked. Each ask first moves the row from READY or REFUSED
 *   to STARTING and counts the attempt, in one conditional UPDATE, so a double tap, a retry or two servers ask once.
 * - Only READY and REFUSED can be asked again, and REFUSED means the provider said no charge was made (a documented refusal)
 *   or its own order shows this attempt's deposit failed, and the order, fetched again first, shows no open one. A lost or odd answer stays STARTING: never asked again, never
 *   called failed; the re-fetched order moves it.
 * - Paid, failed and completed come from the re-fetched order alone (quidax-buy.ts), never from an answer to an ask.
 * - A one-time code is passed on and forgotten. The phone number is kept as its last four digits.
 */

/** An unpaid order may be asked for (again) this long after it was placed: its price is from then. As for a quote. */
export const CHARGE_WINDOW_MS = 10 * 60 * 1000;
/** The database holds these two as well (mobile_money_charges_shape_check). */
export const MAX_CHARGE_ATTEMPTS = 5;
export const MAX_OTP_ATTEMPTS = 5;
/** Prompts one customer may cause in an hour, over all their buys: each one lands on somebody's phone. */
export const MAX_CHARGES_PER_HOUR = 10;
/** A code whose answer was lost may be sent again once the deposit is still open this long after. Over the HTTP timeout. */
export const OTP_RECHECK_MS = 60 * 1000;
/** A buy saved this recently is being asked for by the request that saved it, even if that has not claimed it yet. */
export const ASK_GRACE_MS = 15 * 1000;
/** How often a customer's status screen may make us ask the provider about one buy. */
export const CHARGE_REFRESH_MS = 10 * 1000;

/** Why a charge stands where it does. Stored in `note`. */
export type ChargeNote =
  | ChargeRefusal
  /** The provider said the charge failed; its order has not confirmed that yet. */
  | 'SAID_FAILED'
  | 'WRONG_OTP'
  | 'OTP_NOT_SENT';

/** The states from which the operator may be asked. */
export const ASKABLE: State[] = [State.READY, State.REFUSED];
/** The states in which a code can do something. A lost first answer can hide that one is needed, hence both. */
export const TAKES_OTP: State[] = [State.NEEDS_OTP, State.AWAITING_APPROVAL];
/** The operator may be holding a payment the customer can still approve, or we do not know. */
const LIVE: ReadonlySet<State> = new Set([
  State.STARTING,
  State.AWAITING_APPROVAL,
  State.NEEDS_OTP,
  State.CHECKING_OTP,
  State.CONFIRMING,
]);

export const isMobileMoneyBuy = (
  trade: Pick<CryptoTradeTransaction, 'paymentMethod'>,
): boolean => trade.paymentMethod === PaymentMethodType.MOBILE_MONEY;

// ---------------------------------------------------------------------------------------------------------------------
// What the provider's order says
// ---------------------------------------------------------------------------------------------------------------------

/** The mobile money payment on a fetched order. */
export interface OrderDeposit {
  readonly publicId: string | null;
  readonly status: string | null;
}

const PAID_WORDS: ReadonlySet<string> = new Set(['success', 'successful']);

export function isPaidDeposit(deposit: OrderDeposit | null): boolean {
  return deposit?.status != null && PAID_WORDS.has(deposit.status);
}

type Charge = Pick<
  MobileMoneyCharge,
  'state' | 'attempt' | 'note' | 'otpSentAt' | 'earlierDepositId' | 'updatedAt'
>;

export type ChargeMove = { state: State; note: ChargeNote | null };

/**
 * Where a fetched order moves the charge, or null for nowhere. Pure, O(1).
 * `askedAt`: when the order was asked for. An order from before the charge last changed cannot confirm what came after.
 * `unpaid`: the order is still waiting for its payment.
 */
export function chargeAfterOrder(
  charge: Charge,
  order: { deposit: OrderDeposit | null; unpaid: boolean },
  askedAt: Date,
): ChargeMove | null {
  const { deposit, unpaid } = order;
  const { state } = charge;
  if (charge.attempt === 0) return null;
  if (isPaidDeposit(deposit)) {
    return state === State.PAID ? null : { state: State.PAID, note: null };
  }
  if (!unpaid) return null;
  // We were told nothing was charged, but the order holds a payment that has not failed: asking again could charge twice.
  if (
    state === State.REFUSED &&
    deposit !== null &&
    deposit.status !== 'failed'
  )
    return { state: State.AWAITING_APPROVAL, note: null };
  if (!LIVE.has(state)) return null;
  // A deposit seen before this attempt is not this attempt's. Without an id, only a first attempt can be sure.
  const ours =
    deposit !== null &&
    (deposit.publicId === null
      ? charge.attempt === 1
      : deposit.publicId !== charge.earlierDepositId);
  if (!ours) {
    return state === State.STARTING &&
      charge.note === 'SAID_FAILED' &&
      (deposit === null || deposit.status === 'failed') &&
      charge.updatedAt <= askedAt
      ? { state: State.REFUSED, note: 'DECLINED' }
      : null;
  }
  if (deposit.status === 'failed')
    return { state: State.REFUSED, note: 'DECLINED' };
  // Open at the operator. Its answer to us was lost, so whether a code is needed is unknown (TAKES_OTP).
  if (state === State.STARTING)
    return { state: State.AWAITING_APPROVAL, note: null };
  if (
    state === State.CHECKING_OTP &&
    charge.otpSentAt !== null &&
    askedAt.getTime() - charge.otpSentAt.getTime() >= OTP_RECHECK_MS
  )
    return { state: State.NEEDS_OTP, note: 'OTP_NOT_SENT' };
  return null;
}

/**
 * Applies a fetched order to the trade's charge, inside the caller's transaction and before the trade row is written
 * (charge first, then trade, everywhere). Answers `expired` when this call closed a charge nobody can have paid: not asked
 * for, or refused, and past its window. The caller then cancels the trade in the same transaction.
 */
export async function applyOrderToCharge(
  tx: Prisma.TransactionClient,
  trade: Pick<CryptoTradeTransaction, 'id' | 'createdAt'>,
  order: { deposit: OrderDeposit | null; unpaid: boolean },
  askedAt: Date,
): Promise<{ expired: boolean }> {
  const charge = await tx.mobileMoneyCharge.findUnique({
    where: { tradeId: trade.id },
  });
  if (!charge) return { expired: false };
  const unchanged = {
    id: charge.id,
    state: charge.state,
    attempt: charge.attempt,
  };
  const depositId = order.deposit?.publicId ?? null;
  if (depositId !== null && depositId !== charge.depositId) {
    await tx.mobileMoneyCharge.updateMany({
      where: { id: charge.id, attempt: charge.attempt },
      data: { depositId },
    });
  }
  const move = chargeAfterOrder(charge, order, askedAt);
  if (move) {
    await tx.mobileMoneyCharge.updateMany({ where: unchanged, data: move });
    return { expired: false };
  }
  if (
    order.unpaid &&
    !isPaidDeposit(order.deposit) &&
    ASKABLE.includes(charge.state) &&
    askedAt.getTime() >= trade.createdAt.getTime() + CHARGE_WINDOW_MS
  ) {
    const { count } = await tx.mobileMoneyCharge.updateMany({
      where: unchanged,
      data: { state: State.CLOSED },
    });
    return { expired: count === 1 };
  }
  return { expired: false };
}

/** The provider's fee on a paid deposit, for the trade row; null when it gave none we can read. */
export function depositFee(
  deposit: { fee: string | null } | null,
): Prisma.Decimal | null {
  return deposit ? parseDecimal(deposit.fee) : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// What the customer sees
// ---------------------------------------------------------------------------------------------------------------------

/** What the app shows. Exactly one at a time. */
export type PaymentStep =
  /** Saved, not asked for yet: ask with the retry endpoint. */
  | 'NOT_STARTED'
  /** We do not know yet. Do not pay again; keep polling. */
  | 'CHECKING'
  | 'AWAITING_APPROVAL'
  | 'NEEDS_OTP'
  /** The money is in; the crypto is on its way. */
  | 'PAID'
  | 'COMPLETED'
  /** Nothing was charged and it can be tried again while `canRetry`. */
  | 'REFUSED'
  | 'FAILED'
  | 'EXPIRED';

const STEP_MESSAGE: Record<PaymentStep, string> = {
  NOT_STARTED: 'We have not asked for your payment yet.',
  CHECKING:
    'We are checking your payment with your operator. Please do not pay again.',
  AWAITING_APPROVAL:
    'Approve the payment on your phone by entering your mobile money PIN.',
  NEEDS_OTP: 'Enter the code your operator sent you.',
  PAID: 'We received your payment. Your crypto is on its way.',
  COMPLETED: 'Your crypto has been sent to your wallet.',
  REFUSED: 'Your payment did not go through. Nothing was charged.',
  FAILED:
    'This purchase could not be completed. If you paid, the payment will be returned.',
  EXPIRED: 'This purchase expired. Nothing was charged.',
};

const NOTE_MESSAGE: Partial<Record<ChargeNote, string>> = {
  NAME_MISMATCH:
    'The name on this mobile money account does not match your verified name. Use a number registered in your own name.',
  NUMBER_NOT_ACCEPTED:
    'We could not find this mobile money number. Check the number and the operator.',
  OPERATOR_NOT_SUPPORTED: 'This operator cannot be used right now.',
  IDENTITY_NOT_ACCEPTED:
    'Our payment partner could not use your verified details. Please contact support.',
  LIMIT_REACHED:
    'This purchase is over the daily limit. Try a smaller amount or wait until tomorrow.',
  DECLINED: 'Your operator declined the payment. Nothing was charged.',
  UNAVAILABLE:
    'We could not start the payment. Nothing was charged. Please try again shortly.',
  WRONG_OTP: 'That code was not accepted. Check it and try again.',
  OTP_NOT_SENT: 'We could not check your code. Please enter it again.',
};

const NOTES: ReadonlySet<string> = new Set([
  ...Object.keys(NOTE_MESSAGE),
  'SAID_FAILED',
]);
const isChargeNote = (note: string | null): note is ChargeNote =>
  note !== null && NOTES.has(note);

function stepOfState(state: State): PaymentStep {
  switch (state) {
    case State.READY:
      return 'NOT_STARTED';
    case State.STARTING:
    case State.CHECKING_OTP:
    case State.CONFIRMING:
      return 'CHECKING';
    case State.AWAITING_APPROVAL:
    case State.NEEDS_OTP:
    case State.PAID:
    case State.REFUSED:
      return state;
    case State.CLOSED:
      return 'EXPIRED';
    default: {
      const unreachable: never = state;
      throw new Error(`Unhandled charge state ${String(unreachable)}`);
    }
  }
}

type TradeView = Pick<
  CryptoTradeTransaction,
  'status' | 'needsReview' | 'createdAt'
>;

export function chargeWindowEnd(trade: Pick<TradeView, 'createdAt'>): Date {
  return new Date(trade.createdAt.getTime() + CHARGE_WINDOW_MS);
}

/** Whether the operator may be asked (again) for this trade now. Pure, O(1). */
export function canAsk(
  trade: TradeView,
  charge: Pick<MobileMoneyCharge, 'state' | 'attempt'>,
  now: Date,
): boolean {
  return (
    trade.status === TransactionStatus.PENDING &&
    !trade.needsReview &&
    ASKABLE.includes(charge.state) &&
    charge.attempt < MAX_CHARGE_ATTEMPTS &&
    now < chargeWindowEnd(trade)
  );
}

function stepOf(trade: TradeView, charge: MobileMoneyCharge, now: Date) {
  switch (trade.status) {
    case TransactionStatus.COMPLETED:
      return 'COMPLETED';
    case TransactionStatus.FAILED:
      return 'FAILED';
    case TransactionStatus.CANCELLED:
      return 'EXPIRED';
    case TransactionStatus.PROCESSING:
      return 'PAID';
    case TransactionStatus.PENDING:
      return ASKABLE.includes(charge.state) && now >= chargeWindowEnd(trade)
        ? 'EXPIRED'
        : stepOfState(charge.state);
    default: {
      const unreachable: never = trade.status;
      throw new Error(`Unhandled trade status ${String(unreachable)}`);
    }
  }
}

/** The payment as the app shows it. No provider text and no full phone number. Pure, O(1). */
export function paymentView(
  trade: TradeView,
  charge: MobileMoneyCharge,
  now = new Date(),
) {
  const aboutToAsk =
    trade.status === TransactionStatus.PENDING &&
    charge.state === State.READY &&
    now.getTime() < trade.createdAt.getTime() + ASK_GRACE_MS;
  const step: PaymentStep = aboutToAsk
    ? 'CHECKING'
    : stepOf(trade, charge, now);
  const note =
    (step === 'REFUSED' ||
      step === 'NEEDS_OTP' ||
      step === 'AWAITING_APPROVAL') &&
    isChargeNote(charge.note)
      ? charge.note
      : null;
  const canRetry = !aboutToAsk && canAsk(trade, charge, now);
  return {
    method: PaymentMethodType.MOBILE_MONEY,
    step,
    reason: note,
    message: (note && NOTE_MESSAGE[note]) ?? STEP_MESSAGE[step],
    operator: charge.operator,
    phoneLastFour: charge.phoneLastFour,
    fee: charge.fee && charge.fee.toFixed(),
    attempt: charge.attempt,
    canRetry,
    retryUntil: canRetry ? chargeWindowEnd(trade) : null,
    canSubmitOtp:
      trade.status === TransactionStatus.PENDING &&
      TAKES_OTP.includes(charge.state) &&
      charge.otpAttempts < MAX_OTP_ATTEMPTS,
  };
}

export type PaymentView = ReturnType<typeof paymentView>;
