import type { Logger } from '@nestjs/common';
import {
  type CryptoTradeTransaction,
  CryptoSaleState,
  PaymentMethodType,
  Prisma,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { NotificationService } from '../../../services/notification/notification.service';
import type { TradeNotificationKind } from '../../../services/notification/notification.event';
import type { QuidaxService } from '../../../services/quidax/quidax.service';
import type { QuidaxOffRampRecord } from '../../../services/quidax/quidax.interfaces';
import {
  lookupChain,
  type ChainIdentity,
  type ChainIndex,
} from '../../../services/openxswitch/openxswitch-chains';
import { bestEffort } from '../../../utils/best-effort.util';
import { exactPlus, parseDecimal } from '../../../utils/decimal.util';
import {
  flagTradeForReview,
  type ReviewReason,
} from '../../reconciliation/review';
import type { SaleApplyResult, SyncResult } from '../trading/trade-provider';

/**
 * B26 (D-011, option a): a crypto sale. Quidax's off-ramp pays the customer's own bank account; we never touch the fiat
 * ledger. The customer's crypto leaves through the locked withdrawal path (recordWithdrawal), as an ordinary WITHDRAW row
 * that the sale names, so holds, the balance check, idempotency, the 2-minute slot and the reconciler all apply.
 *
 * Invariants
 * - Gross-up: what is sent (and held) is `amount + fee`, where `fee` is OpenXSwitch's network fee for exactly that send,
 *   in the same token. OpenXSwitch takes the fee out of what is sent, so Quidax receives exactly `amount`, which is what it
 *   requires. Decimal throughout, at the token's precision; a fee we cannot represent or read refuses the sale.
 * - The sale state only moves forward (SALE_RANK), through one conditional UPDATE per move (claim-once), so replays, a
 *   webhook racing the requery and out-of-order events move it once and never back. A final state never changes; a
 *   different final state from Quidax goes to a person. One exception, F1 (reopenSentSale): a FAILED that rested only
 *   on our belief that the send did not happen is reopened to CRYPTO_SENT when OpenXSwitch verifies it did, and flagged.
 * - Facts about the sale come from Quidax's API (the order re-fetched by OUR merchant reference) and from OpenXSwitch's
 *   verified withdrawal outcome, never from a webhook body or the client.
 * - Notifications are sent after the commit, once per (kind, trade).
 */

// ---------------------------------------------------------------------------------------------------------------------
// The state machine
// ---------------------------------------------------------------------------------------------------------------------

/** Forward order. Finals share the top rank, so none can follow another. */
export const SALE_RANK: Record<CryptoSaleState, number> = {
  SENDING: 0,
  CRYPTO_SENT: 1,
  QUIDAX_RECEIVED: 2,
  NEEDS_ATTENTION: 3,
  PAID_OUT: 4,
  FAILED: 4,
  REFUNDED: 4,
};

const ALL_SALE_STATES = Object.values(CryptoSaleState);

export function isFinalSaleState(state: CryptoSaleState): boolean {
  return SALE_RANK[state] === 4;
}

/** What moved a sale: Quidax's record, or OpenXSwitch's verified outcome of the send. */
export type SaleCause = 'quidax' | 'send-succeeded' | 'send-failed';

/**
 * The states a sale may move to `target` from, for `cause`. Pure, O(states).
 * - Quidax: any state of strictly lower rank (a final from any non-final state).
 * - The send succeeding: only SENDING (Quidax may already have reported the crypto received, which says more).
 * - The send failing: only SENDING or CRYPTO_SENT. Once Quidax has reported the crypto received, a failed send
 *   contradicts it: never applied, a person looks (applySaleSendOutcome).
 */
export function saleStatesMovableTo(
  target: CryptoSaleState,
  cause: SaleCause,
): CryptoSaleState[] {
  switch (cause) {
    case 'quidax':
      return ALL_SALE_STATES.filter(
        (state) => SALE_RANK[state] < SALE_RANK[target],
      );
    case 'send-succeeded':
      return target === CryptoSaleState.CRYPTO_SENT
        ? [CryptoSaleState.SENDING]
        : [];
    case 'send-failed':
      return target === CryptoSaleState.FAILED
        ? [CryptoSaleState.SENDING, CryptoSaleState.CRYPTO_SENT]
        : [];
    default: {
      const unreachable: never = cause;
      throw new Error(`Unhandled sale cause ${String(unreachable)}`);
    }
  }
}

/** The trade status the app has always read, derived from the sale state. Exhaustive. */
export function tradeStatusForSaleState(
  state: CryptoSaleState,
): TransactionStatus {
  switch (state) {
    case CryptoSaleState.SENDING:
    case CryptoSaleState.CRYPTO_SENT:
      return TransactionStatus.PENDING;
    case CryptoSaleState.QUIDAX_RECEIVED:
    case CryptoSaleState.NEEDS_ATTENTION:
      return TransactionStatus.PROCESSING;
    case CryptoSaleState.PAID_OUT:
      return TransactionStatus.COMPLETED;
    case CryptoSaleState.FAILED:
    case CryptoSaleState.REFUNDED:
      return TransactionStatus.FAILED;
    default: {
      const unreachable: never = state;
      throw new Error(`Unhandled sale state ${String(unreachable)}`);
    }
  }
}

const NOTIFY_ON: Partial<Record<CryptoSaleState, TradeNotificationKind>> = {
  QUIDAX_RECEIVED: 'crypto.sell.processing',
  PAID_OUT: 'crypto.sell.completed',
  FAILED: 'crypto.sell.failed',
  REFUNDED: 'crypto.sell.refunded',
};

/**
 * What the customer is told when a sale has just MOVED to `state`. A sale a late verified send reopened (F1,
 * `saleReopenedAt` set) was already told "Crypto sale failed" and then "not over yet" (crypto.sell.resumed); a failure
 * now is a new fact, so it has its own kind (B26.3 F2). crypto.sell.failed again would be deduplicated (one notification
 * per kind and trade) and the customer would hear nothing. The other moves after a reopen (processing, completed,
 * refunded) have never been sent for the sale, because a send failure only fails a sale before Quidax reports it
 * received. Pure, O(1).
 */
export function saleMoveNotificationKind(
  state: CryptoSaleState,
  saleReopenedAt: Date | null,
): TradeNotificationKind | undefined {
  if (state === CryptoSaleState.FAILED && saleReopenedAt !== null) {
    return 'crypto.sell.failed_after_resume';
  }
  return NOTIFY_ON[state];
}

/** The fields one move writes: the state, the derived status, and completion for a payout. */
function moveData(
  target: CryptoSaleState,
  now: Date,
): Prisma.CryptoTradeTransactionUpdateManyMutationInput {
  return {
    saleState: target,
    status: tradeStatusForSaleState(target),
    ...(target === CryptoSaleState.PAID_OUT
      ? { completed: true, completedAt: now }
      : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The gross-up
// ---------------------------------------------------------------------------------------------------------------------

export type GrossUp =
  | {
      kind: 'ok';
      /** What is sent to the deposit address and held: amount + fee. */
      send: Prisma.Decimal;
      fee: Prisma.Decimal;
    }
  | {
      kind: 'refused';
      reason:
        | 'fee-unreadable'
        | 'fee-token-differs'
        | 'fee-not-representable'
        | 'amount-precision';
    };

/**
 * The amount to send so that Quidax receives exactly `amount` after OpenXSwitch takes its network fee out of it. Pure,
 * O(1), exact (Decimal).
 *
 * Invariant on `ok`: send = amount + fee, send - fee = amount exactly, fee >= 0, and send has at most `decimals` places.
 * Refused, and nothing is sent, when:
 * - the fee is not a non-negative plain number, or the estimate does not name the fee's token (`fee-unreadable`, F5);
 * - the fee is charged in another token (`fee-token-differs`): OpenXSwitch would not take it out of the send, and whether
 *   it is then deducted elsewhere is not documented, so Quidax could receive the wrong amount;
 * - the fee has more places than the token (`fee-not-representable`): rounding it either way would make Quidax receive
 *   a different amount than it expects;
 * - the amount itself has more places than the token (`amount-precision`).
 */
export function grossUpForNetworkFee(input: {
  amount: Prisma.Decimal;
  fee: string | null | undefined;
  feeToken: string | null | undefined;
  token: string;
  decimals: number;
}): GrossUp {
  const { amount, token, decimals } = input;
  if (amount.decimalPlaces() > decimals) {
    return { kind: 'refused', reason: 'amount-precision' };
  }
  const fee =
    typeof input.fee === 'string' &&
    /^\d{1,40}(?:\.\d{1,40})?$/.test(input.fee.trim())
      ? parseDecimal(input.fee)
      : null;
  if (!fee || fee.isNegative()) {
    return { kind: 'refused', reason: 'fee-unreadable' };
  }
  // F5: a fee estimate that does not name its token is unreadable, never assumed to be in the token sold.
  const feeToken =
    typeof input.feeToken === 'string'
      ? input.feeToken.trim().toUpperCase()
      : '';
  if (!feeToken) return { kind: 'refused', reason: 'fee-unreadable' };
  if (feeToken !== token.toUpperCase()) {
    return { kind: 'refused', reason: 'fee-token-differs' };
  }
  if (fee.decimalPlaces() > decimals) {
    return { kind: 'refused', reason: 'fee-not-representable' };
  }
  // Exact: Prisma.Decimal rounds every operation to 20 significant digits, which a Decimal(38,18) amount can exceed.
  return { kind: 'ok', send: exactPlus(amount, fee), fee };
}

// ---------------------------------------------------------------------------------------------------------------------
// The name rule: one shared rule for sales and fiat payout accounts (F4, B110), in utils/name-match.util.ts.
// ---------------------------------------------------------------------------------------------------------------------

export {
  nameTokens,
  namesMatch,
  verifiedNameFromParts,
} from '../../../utils/name-match.util';

/** The error when a payout account's name is not the customer's verified name (Quidax would refuse it too). */
export const SALE_NAME_MISMATCH =
  'The name on this bank account does not match your verified name. Choose an account in your own name.';

export function saleNameMismatch(method: PaymentMethodType): string {
  return method === PaymentMethodType.MOBILE_MONEY
    ? SALE_NAME_MISMATCH.replace('bank', 'mobile money')
    : SALE_NAME_MISMATCH;
}

/** Bank account numbers are never stored on a trade or logged in full (AGENTS.md §4): the last 4 digits only. */
export function maskAccountNumber(accountNumber: string): string {
  const digits = accountNumber.trim();
  return digits.length <= 4 ? '****' : `******${digits.slice(-4)}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The chain rule (B95)
// ---------------------------------------------------------------------------------------------------------------------

export type SaleChain =
  /** The request names a listed chain that the asset is configured to sell on. */
  | { kind: 'found'; chain: ChainIdentity }
  /** The request names more than one listed chain. */
  | { kind: 'ambiguous' }
  /** The request names no listed chain. */
  | { kind: 'unknown' }
  /** The request names a listed chain, but none of the asset's sell networks resolves to it. */
  | { kind: 'not-tradeable' };

/**
 * B95: the chain a sale is on, by the B2.x chain rules, under ONE list snapshot. The request is looked up like any client
 * text (lookupChain); each configured sell network of the asset is looked up the same way, and the sale may go ahead
 * only on a configured network that resolves to the same slug. A configured network that is ambiguous or not listed
 * never matches anything, so a misconfigured network is a clean refusal, not a guess. Pure, O(configured).
 */
export function resolveSaleChain(
  index: ChainIndex,
  configured: readonly string[],
  requested: string,
): SaleChain {
  const wanted = lookupChain(index, requested);
  if (wanted.kind !== 'found') return wanted;
  const listed = configured.some((network) => {
    const found = lookupChain(index, network);
    return found.kind === 'found' && found.chain.slug === wanted.chain.slug;
  });
  return listed ? wanted : { kind: 'not-tradeable' };
}

// ---------------------------------------------------------------------------------------------------------------------
// Quidax's record of the order
// ---------------------------------------------------------------------------------------------------------------------

/** Every status Quidax documents for a Ramp transaction (quidax-buy.ts has the same list for buys). */
type QuidaxSellStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'needs_attention'
  | 'failed'
  | 'refunded'
  | 'abandoned'
  | 'cancelled'
  | 'account_expired'
  | 'swap_reversed';

export type QuidaxSaleMapping =
  | { kind: 'move'; target: CryptoSaleState; review: ReviewReason | null }
  | { kind: 'hold'; review: ReviewReason | null };

/**
 * Exhaustive over the documented statuses (a new one fails to compile until mapped):
 * - pending: Quidax is waiting for the crypto. Nothing to move.
 * - processing: the crypto deposit was received, or the payout is processing (sell_transaction.processing).
 * - completed: the bank payout is done (sell_transaction.successful).
 * - needs_attention: Quidax's own review state (the sell_transaction.failed sample, an amount that does not match):
 *   not final, flagged for a person.
 * - failed, abandoned, cancelled, account_expired: ended without a payout. FAILED, and flagged, because the crypto
 *   has left the customer's wallet by then and a person must see that Quidax returns it.
 * - refunded: Quidax returned the crypto; it arrives as an ordinary deposit (see NOTES.md for how it is tied).
 * - swap_reversed: no documented meaning for a sale; a person decides, nothing moves.
 */
const SELL_MAPPING = {
  pending: { kind: 'hold', review: null },
  processing: {
    kind: 'move',
    target: CryptoSaleState.QUIDAX_RECEIVED,
    review: null,
  },
  completed: { kind: 'move', target: CryptoSaleState.PAID_OUT, review: null },
  needs_attention: {
    kind: 'move',
    target: CryptoSaleState.NEEDS_ATTENTION,
    review: 'provider-needs-attention',
  },
  failed: {
    kind: 'move',
    target: CryptoSaleState.FAILED,
    review: 'sale-failed-after-send',
  },
  abandoned: {
    kind: 'move',
    target: CryptoSaleState.FAILED,
    review: 'sale-failed-after-send',
  },
  cancelled: {
    kind: 'move',
    target: CryptoSaleState.FAILED,
    review: 'sale-failed-after-send',
  },
  account_expired: {
    kind: 'move',
    target: CryptoSaleState.FAILED,
    review: 'sale-failed-after-send',
  },
  refunded: { kind: 'move', target: CryptoSaleState.REFUNDED, review: null },
  swap_reversed: { kind: 'hold', review: 'provider-status-unrecognised' },
} as const satisfies Record<QuidaxSellStatus, QuidaxSaleMapping>;

function isQuidaxSellStatus(value: string): value is QuidaxSellStatus {
  return Object.hasOwn(SELL_MAPPING, value);
}

/** Quidax's sell status in the one form the mapping reads and providerFinalStatus stores: trimmed, lower case. O(length). */
export function normaliseQuidaxSellStatus(raw: string): string {
  return raw.trim().toLowerCase();
}

/** O(1). Anything undocumented goes to a person and moves nothing. */
export function mapQuidaxSellStatus(raw: string): QuidaxSaleMapping {
  const status = normaliseQuidaxSellStatus(raw);
  return isQuidaxSellStatus(status)
    ? SELL_MAPPING[status]
    : { kind: 'hold', review: 'provider-status-unrecognised' };
}

/** Why the fetched order is not this sale's, or null when it matches. Pure, O(1). */
export function saleOrderMismatch(
  trade: Pick<
    CryptoTradeTransaction,
    | 'sequenceId'
    | 'transactionId'
    | 'fiatCurrency'
    | 'cryptoCurrency'
    | 'cryptoAmount'
  >,
  record: QuidaxOffRampRecord,
): string | null {
  if (record.merchantReference !== trade.sequenceId) return 'reference';
  if (trade.transactionId !== null && record.publicId !== trade.transactionId)
    return 'public-id';
  if (record.mode !== 'sell') return 'mode';
  if (record.fromCurrency !== trade.cryptoCurrency.toLowerCase())
    return 'crypto-currency';
  if (record.toCurrency !== trade.fiatCurrency.toLowerCase())
    return 'fiat-currency';
  const fetched = parseDecimal(record.fromAmount);
  if (!fetched?.equals(trade.cryptoAmount)) return 'amount';
  return null;
}

export type SaleDeps = {
  prisma: PrismaService;
  notifications: NotificationService;
  logger: Logger;
};

/**
 * Applies one fetched Quidax order to our sale. O(1) queries: a conditional update, a read, a flag, a sync stamp, all in
 * one transaction. See the module comment for the invariants.
 */
export async function applyQuidaxSaleRecord(
  { prisma, notifications, logger }: SaleDeps,
  trade: CryptoTradeTransaction,
  record: QuidaxOffRampRecord,
  now = new Date(),
): Promise<SaleApplyResult> {
  const mismatch = saleOrderMismatch(trade, record);
  const mapping: QuidaxSaleMapping = mismatch
    ? { kind: 'hold', review: 'provider-record-mismatch' }
    : mapQuidaxSellStatus(record.status);

  const outcome = await prisma.$transaction(async (tx) => {
    let moved = false;
    if (mapping.kind === 'move') {
      const { count } = await tx.cryptoTradeTransaction.updateMany({
        where: {
          id: trade.id,
          type: TransactionType.SELL_CRYPTO,
          saleState: { in: saleStatesMovableTo(mapping.target, 'quidax') },
        },
        data: {
          ...moveData(mapping.target, now),
          cryptoResponse: orderJson(record),
        },
      });
      moved = count === 1;
    }
    const current = await tx.cryptoTradeTransaction.findUniqueOrThrow({
      where: { id: trade.id },
      select: { saleState: true, status: true, saleReopenedAt: true },
    });
    const state = current.saleState;
    if (state === null) {
      throw new Error(`Trade ${trade.id} is not a sale`);
    }

    let review: ReviewReason | null = mapping.review;
    if (
      mapping.kind === 'move' &&
      isFinalSaleState(mapping.target) &&
      isFinalSaleState(state) &&
      state !== mapping.target
    ) {
      review = 'conflicting-final-status';
    }
    const flagged = review
      ? await flagTradeForReview(tx, trade.id, review)
      : false;
    await tx.cryptoTradeTransaction.update({
      where: { id: trade.id },
      data: { providerStatus: record.status, providerSyncedAt: now },
    });
    // N4: Quidax ended this sale. Write-once (the first final status stands), and only from a record that is this
    // sale's own (a mismatch maps to 'hold'): reopenSentSale must never forget it because a later fetch answered
    // something else. Stored in the mapping's form (B26.3), so " Failed " and "failed" are one status.
    if (mapping.kind === 'move' && isFinalSaleState(mapping.target)) {
      await tx.cryptoTradeTransaction.updateMany({
        where: { id: trade.id, providerFinalStatus: null },
        data: { providerFinalStatus: normaliseQuidaxSellStatus(record.status) },
      });
    }
    return {
      state,
      status: current.status,
      moved,
      review,
      flagged,
      saleReopenedAt: current.saleReopenedAt,
    };
  });

  const line = `quidax sale ${trade.reference} (${trade.sequenceId ?? 'no merchant ref'}) quidax=${record.status}${mismatch ? ` mismatch=${mismatch}` : ''} state=${outcome.state}`;
  if (outcome.flagged)
    logger.warn(`${line}: flagged for review (${outcome.review})`);
  else if (outcome.moved) logger.log(`${line}: moved`);

  const kind = outcome.moved
    ? saleMoveNotificationKind(outcome.state, outcome.saleReopenedAt)
    : undefined;
  if (kind) {
    await bestEffort(
      logger,
      `Sale ${kind} notification for ${trade.reference}`,
      () =>
        notifications.notify({ kind, userId: trade.userId, tradeId: trade.id }),
    );
  }
  return {
    state: outcome.state,
    status: outcome.status,
    moved: outcome.moved,
    review: outcome.review,
  };
}

/** Only what Quidax's API said, for the person reviewing and for support (no bank details are in it). */
function orderJson(record: QuidaxOffRampRecord): Prisma.InputJsonObject {
  return {
    status: record.status,
    ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
    ...(record.cryptoDeposit
      ? {
          cryptoDeposit: {
            status: record.cryptoDeposit.status,
            amount: record.cryptoDeposit.amount,
            txid: record.cryptoDeposit.txid,
          },
        }
      : {}),
    ...(record.fiatPayout
      ? {
          fiatPayout: {
            status: record.fiatPayout.status,
            amount: record.fiatPayout.amount,
            currency: record.fiatPayout.currency,
          },
        }
      : {}),
  };
}

/** Re-fetches the order by OUR stored merchant reference and applies it. Never throws for a provider problem. */
export async function syncQuidaxSale(
  deps: SaleDeps & {
    quidax: Pick<QuidaxService, 'getOffRampTransaction'>;
  },
  trade: CryptoTradeTransaction,
  now = new Date(),
): Promise<SyncResult<SaleApplyResult>> {
  if (!trade.sequenceId)
    return { kind: 'unclear', reason: 'no-merchant-reference' };
  const lookup = await deps.quidax.getOffRampTransaction(trade.sequenceId);
  switch (lookup.kind) {
    case 'found':
      return {
        kind: 'applied',
        result: await applyQuidaxSaleRecord(deps, trade, lookup.record, now),
      };
    case 'not-found':
      // We confirmed this order with Quidax, so "no such order" is odd, not final: looked at again, then a person.
      return { kind: 'unclear', reason: 'quidax-has-no-such-order' };
    case 'unclear':
      return { kind: 'unclear', reason: lookup.reason };
    default: {
      const unreachable: never = lookup;
      throw new Error(`Unhandled Quidax lookup ${JSON.stringify(unreachable)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The send's verified outcome (OpenXSwitch)
// ---------------------------------------------------------------------------------------------------------------------

/** What the send's outcome did to the sale it belongs to; null when the withdrawal is not a sale's. */
export type SaleSendResult = {
  tradeId: string;
  userId: string;
  reference: string;
  moved: boolean;
  state: CryptoSaleState;
  /** Set when the outcome contradicts what we or Quidax already recorded, and the sale was flagged now. */
  flagged: ReviewReason | null;
  /** N3: the sale was FAILED and this verified send reopened it (F1); the customer must hear that it is not over. */
  reopened: boolean;
  /** B26.3 F2: when the sale was reopened before this outcome (saleMoveNotificationKind), or null. */
  saleReopenedAt: Date | null;
};

/** The review reason for a sale whose send OpenXSwitch verified as sent after the sale was failed (F1). */
export const SALE_SENT_AFTER_FAILED: ReviewReason = 'sale-sent-after-failed';

/**
 * Moves the sale a crypto withdrawal belongs to, from OpenXSwitch's verified outcome of that withdrawal (or our own
 * definite knowledge that nothing was sent). Runs INSIDE the caller's transaction, under its wallet lock, so the
 * withdrawal row and the sale move together. O(1): a lookup by the unique cryptoTransactionId, conditional updates.
 * - succeeded: SENDING -> CRYPTO_SENT.
 * - failed: SENDING / CRYPTO_SENT -> FAILED (the withdrawal's FAILED status has released the hold). A failure after
 *   Quidax reported the crypto received is a contradiction: flagged `sale-send-conflict`, nothing moved.
 * - succeeded on a FAILED sale (F1): the withdrawal row itself goes failed -> success by design (STATUS_RANK: the
 *   reconciler fails a send OpenXSwitch had no record of only to release our hold, and a later verified success still
 *   completes it). The crypto has left for Quidax's deposit address, so the sale is always flagged
 *   `sale-sent-after-failed`, never silent. See reopenSentSale for when it also moves.
 */
export async function applySaleSendOutcome(
  tx: Pick<Prisma.TransactionClient, 'cryptoTradeTransaction'>,
  cryptoTransactionId: string,
  outcome: 'succeeded' | 'failed',
  now = new Date(),
): Promise<SaleSendResult | null> {
  const sale = await tx.cryptoTradeTransaction.findUnique({
    where: { cryptoTransactionId },
    select: {
      id: true,
      userId: true,
      reference: true,
      saleState: true,
      saleReopenedAt: true,
    },
  });
  if (!sale || sale.saleState === null) return null;
  const target =
    outcome === 'succeeded'
      ? CryptoSaleState.CRYPTO_SENT
      : CryptoSaleState.FAILED;
  const cause: SaleCause =
    outcome === 'succeeded' ? 'send-succeeded' : 'send-failed';
  const { count } = await tx.cryptoTradeTransaction.updateMany({
    where: {
      id: sale.id,
      saleState: { in: saleStatesMovableTo(target, cause) },
    },
    data: moveData(target, now),
  });
  let moved = count === 1;
  let state = moved
    ? target
    : ((
        await tx.cryptoTradeTransaction.findUniqueOrThrow({
          where: { id: sale.id },
          select: { saleState: true },
        })
      ).saleState ?? sale.saleState);
  let flagged: ReviewReason | null = null;
  let reopened = false;
  if (
    !moved &&
    outcome === 'failed' &&
    state !== CryptoSaleState.FAILED &&
    SALE_RANK[state] >= SALE_RANK[CryptoSaleState.QUIDAX_RECEIVED]
  ) {
    const reason: ReviewReason = 'sale-send-conflict';
    if (await flagTradeForReview(tx, sale.id, reason)) flagged = reason;
  }
  if (!moved && outcome === 'succeeded' && state === CryptoSaleState.FAILED) {
    if (await reopenSentSale(tx, sale.id, now)) {
      moved = true;
      reopened = true;
      state = CryptoSaleState.CRYPTO_SENT;
    }
    if (await flagTradeForReview(tx, sale.id, SALE_SENT_AFTER_FAILED))
      flagged = SALE_SENT_AFTER_FAILED;
  }
  return {
    tradeId: sale.id,
    userId: sale.userId,
    reference: sale.reference,
    moved,
    state,
    flagged,
    reopened,
    saleReopenedAt: sale.saleReopenedAt,
  };
}

/**
 * F1: FAILED -> CRYPTO_SENT, the one move against SALE_RANK, and only when the FAILED was OUR inference about the send
 * (the send was refused, or OpenXSwitch had no record of it) and Quidax has reported no final status of its own. Why
 * this does not break the monotonic rule: the rule is that a verified fact is never undone. Here the only fact behind
 * FAILED was "the send did not happen", and OpenXSwitch's verified success has just disproved it, exactly as it moves
 * the withdrawal row failed -> success. Keeping FAILED would be worse than wrong: Quidax is about to pay the customer
 * for crypto it received, and a FAILED sale is out of the requery and answers any Quidax final status as a conflict, so
 * our record could never learn the truth. Back at CRYPTO_SENT, the requery and the webhook apply Quidax's record
 * forward as for any sale; the `sale-sent-after-failed` flag keeps it in front of a person, and the requery still looks
 * at it while flagged (the reconciler's sale scan).
 *
 * A FAILED that Quidax reported (failed, cancelled, abandoned, expired; or a refund) stands: Quidax's record is the fact
 * there, and the flag alone sends it to a person. N4 (B26.2): that is keyed on providerFinalStatus, which records whether
 * Quidax EVER reported a final status for this sale and is never overwritten, not on providerStatus, which every fetch
 * overwrites. Whether Quidax can answer a non-final status after a final one is not documented; with this key it does
 * not matter. Conditional UPDATE, so a Quidax final status landing at the same moment wins and this does nothing
 * (Postgres re-checks the WHERE on the changed row). O(1).
 */
async function reopenSentSale(
  tx: Pick<Prisma.TransactionClient, 'cryptoTradeTransaction'>,
  tradeId: string,
  now: Date,
): Promise<boolean> {
  const { count } = await tx.cryptoTradeTransaction.updateMany({
    where: {
      id: tradeId,
      saleState: CryptoSaleState.FAILED,
      providerFinalStatus: null,
    },
    data: {
      ...moveData(CryptoSaleState.CRYPTO_SENT, now),
      // Due now, so the next requery run asks Quidax where the crypto stands.
      nextReconcileAt: now,
      // B26.3 F2: the customer has now been told "failed" then "not over"; a later failure gets its own notice.
      saleReopenedAt: now,
    },
  });
  return count === 1;
}

/**
 * After the commit: the customer hears about a sale the send failed, and (N3) about a failed sale a late verified send
 * reopened, which they were told had failed. Never throws.
 */
export async function notifySaleSendOutcome(
  deps: Pick<SaleDeps, 'notifications' | 'logger'>,
  result: SaleSendResult | null,
): Promise<void> {
  if (!result) return;
  if (result.flagged) {
    deps.logger.error(
      result.flagged === SALE_SENT_AFTER_FAILED
        ? `sale ${result.reference}: OpenXSwitch reports the send succeeded after the sale had failed; state=${result.state}; flagged ${result.flagged}`
        : `sale ${result.reference}: OpenXSwitch reports the send failed after Quidax reported the crypto received; flagged ${result.flagged}`,
    );
  }
  const kind: TradeNotificationKind | undefined = result.reopened
    ? 'crypto.sell.resumed'
    : result.moved
      ? saleMoveNotificationKind(result.state, result.saleReopenedAt)
      : undefined;
  if (!kind) return;
  await bestEffort(
    deps.logger,
    `Sale ${kind} notification for ${result.reference}`,
    () =>
      deps.notifications.notify({
        kind,
        userId: result.userId,
        tradeId: result.tradeId,
      }),
  );
}
