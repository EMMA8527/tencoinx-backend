import type { Logger } from '@nestjs/common';
import {
  type CryptoTradeTransaction,
  Prisma,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { NotificationService } from '../../../services/notification/notification.service';
import type { TradeNotificationKind } from '../../../services/notification/notification.event';
import type { QuidaxService } from '../../../services/quidax/quidax.service';
import type { QuidaxOnRampRecord } from '../../../services/quidax/quidax.interfaces';
import { bestEffort } from '../../../utils/best-effort.util';
import { parseDecimal } from '../../../utils/decimal.util';
import {
  flagTradeForReview,
  type ReviewReason,
} from '../../reconciliation/review';
import type { BuyApplyResult, SyncResult } from '../trading/trade-provider';
import {
  applyOrderToCharge,
  depositFee,
  isMobileMoneyBuy,
  isPaidDeposit,
} from './mobile-money-charge';

/**
 * B70: moves Quidax buys out of PENDING, from Quidax's own record of the order (GET on_ramp_transaction/{merchant
 * reference}). The webhook and the requery both end here, so a buy settles the same way whichever sees it first.
 *
 * Invariants
 * - Facts come from the fetched order only, never from a webhook body.
 * - A buy only moves forward: PENDING (0) < PROCESSING (1) < final (2: COMPLETED, FAILED, CANCELLED). Each move is one
 *   conditional UPDATE on the trade row (claim-once), so replays, out-of-order events and a webhook racing the requery
 *   move it once and never back. A final status never changes; a different final status from Quidax goes to a person.
 * - An order that does not match ours (reference, id, side, currencies, amount), or a status we cannot interpret, is
 *   never acted on: the trade is flagged for review and keeps its status, so it still counts toward limits.
 * - Notifications are sent after the commit, once per (kind, trade) through the notification dedupe key.
 */

/** Every status Quidax documents for a Ramp transaction (fetch-on-ramp-transactions enum, plus account_expired). */
export const QUIDAX_RAMP_STATUSES = [
  'pending',
  'processing',
  'completed',
  'needs_attention',
  'failed',
  'refunded',
  'abandoned',
  'cancelled',
  'account_expired',
  'swap_reversed',
] as const;

export type QuidaxRampStatus = (typeof QUIDAX_RAMP_STATUSES)[number];

/** What a Quidax status means for our buy: a status to move to, and/or a reason a person must look. */
export type QuidaxBuyMapping =
  | { kind: 'status'; status: TransactionStatus }
  | { kind: 'review'; status: TransactionStatus | null; reason: ReviewReason };

/**
 * The one table, exhaustive over the documented statuses (a new one in QUIDAX_RAMP_STATUSES fails to compile until it is
 * mapped here).
 * - refunded: Quidax returned the payment, nothing was delivered: FAILED (it stops counting toward limits).
 * - abandoned, cancelled, account_expired: never paid: CANCELLED.
 * - needs_attention: paid, but Quidax's payout or deposit failed. Not final: kept PROCESSING (still counted) and flagged,
 *   because Quidax may still complete or refund it, and a person may have to chase it.
 * - swap_reversed: documented for the list endpoint with no meaning given for a buy: a person decides.
 */
const MAPPING = {
  pending: { kind: 'status', status: TransactionStatus.PENDING },
  processing: { kind: 'status', status: TransactionStatus.PROCESSING },
  completed: { kind: 'status', status: TransactionStatus.COMPLETED },
  failed: { kind: 'status', status: TransactionStatus.FAILED },
  refunded: { kind: 'status', status: TransactionStatus.FAILED },
  abandoned: { kind: 'status', status: TransactionStatus.CANCELLED },
  cancelled: { kind: 'status', status: TransactionStatus.CANCELLED },
  account_expired: { kind: 'status', status: TransactionStatus.CANCELLED },
  needs_attention: {
    kind: 'review',
    status: TransactionStatus.PROCESSING,
    reason: 'provider-needs-attention',
  },
  swap_reversed: {
    kind: 'review',
    status: null,
    reason: 'provider-status-unrecognised',
  },
} as const satisfies Record<QuidaxRampStatus, QuidaxBuyMapping>;

function isQuidaxRampStatus(value: string): value is QuidaxRampStatus {
  return Object.hasOwn(MAPPING, value);
}

/** O(1). Case and surrounding space are ignored; anything undocumented goes to a person and moves nothing. */
export function mapQuidaxBuyStatus(raw: string): QuidaxBuyMapping {
  const status = raw.trim().toLowerCase();
  return isQuidaxRampStatus(status)
    ? MAPPING[status]
    : { kind: 'review', status: null, reason: 'provider-status-unrecognised' };
}

/**
 * As mapQuidaxBuyStatus, for a whole record: a buy whose mobile money payment Quidax reports as received is never unpaid
 * or over without a refund. Quidax documents a GHS order with `status: failed` beside `mobile_money_deposit.status:
 * success`, in its `processing` event ("preserved exactly as supplied"), so that pair keeps the buy open, for a person. A
 * bank transfer has no mobile money deposit, so its mapping is unchanged. Pure, O(1).
 */
export function mapQuidaxBuyRecord(
  record: Pick<QuidaxOnRampRecord, 'status' | 'mobileMoneyDeposit'>,
): QuidaxBuyMapping {
  const mapping = mapQuidaxBuyStatus(record.status);
  if (!isPaidDeposit(record.mobileMoneyDeposit)) return mapping;
  if (mapping.status === TransactionStatus.PENDING)
    return { kind: 'status', status: TransactionStatus.PROCESSING };
  return record.status !== 'refunded' &&
    (mapping.status === TransactionStatus.FAILED ||
      mapping.status === TransactionStatus.CANCELLED)
    ? {
        kind: 'review',
        status: TransactionStatus.PROCESSING,
        reason: 'provider-needs-attention',
      }
    : mapping;
}

const RANK: Record<TransactionStatus, number> = {
  PENDING: 0,
  PROCESSING: 1,
  COMPLETED: 2,
  FAILED: 2,
  CANCELLED: 2,
};

const ALL_STATUSES = Object.values(TransactionStatus);

/** Statuses a buy may move to `target` from: strictly lower rank. */
function statusesBelow(target: TransactionStatus): TransactionStatus[] {
  return ALL_STATUSES.filter((status) => RANK[status] < RANK[target]);
}

export function isFinalTradeStatus(status: TransactionStatus): boolean {
  return RANK[status] === 2;
}

const NOTIFY_ON: Partial<Record<TransactionStatus, TradeNotificationKind>> = {
  PROCESSING: 'crypto.buy.processing',
  COMPLETED: 'crypto.buy.completed',
  CANCELLED: 'crypto.buy.cancelled',
  FAILED: 'crypto.buy.failed',
};

/** Why the fetched order is not this trade's, or null when it matches. Pure, O(1). */
export function orderMismatch(
  trade: Pick<
    CryptoTradeTransaction,
    | 'sequenceId'
    | 'transactionId'
    | 'fiatCurrency'
    | 'cryptoCurrency'
    | 'fiatAmount'
    | 'settlementInfo'
  >,
  record: QuidaxOnRampRecord,
): string | null {
  if (record.merchantReference !== trade.sequenceId) return 'reference';
  if (trade.transactionId !== null && record.publicId !== trade.transactionId)
    return 'public-id';
  if (record.mode !== 'buy') return 'mode';
  if (record.fromCurrency !== trade.fiatCurrency.toLowerCase())
    return 'fiat-currency';
  if (record.toCurrency !== trade.cryptoCurrency.toLowerCase())
    return 'crypto-currency';
  // The order's own from_amount as Quidax gave it when it was placed (settlementInfo), else the amount we stored.
  const placed =
    parseDecimal(storedFromAmount(trade.settlementInfo)) ?? trade.fiatAmount;
  const fetched = parseDecimal(record.fromAmount);
  if (!fetched?.equals(placed)) return 'amount';
  return null;
}

function storedFromAmount(info: Prisma.JsonValue | null): unknown {
  return info && typeof info === 'object' && !Array.isArray(info)
    ? info.from_amount
    : undefined;
}

export type QuidaxBuyDeps = {
  prisma: PrismaService;
  notifications: NotificationService;
  logger: Logger;
};

/**
 * Applies one fetched Quidax order to our buy. O(1) queries: a conditional update, a flag, a read back. See the module
 * comment for the invariants.
 */
export async function applyQuidaxBuyRecord(
  { prisma, notifications, logger }: QuidaxBuyDeps,
  trade: CryptoTradeTransaction,
  record: QuidaxOnRampRecord,
  now = new Date(),
): Promise<BuyApplyResult> {
  const mismatch = orderMismatch(trade, record);
  const mapping: QuidaxBuyMapping = mismatch
    ? { kind: 'review', status: null, reason: 'provider-record-mismatch' }
    : mapQuidaxBuyRecord(record);
  const paid = !mismatch && isPaidDeposit(record.mobileMoneyDeposit);

  const outcome = await prisma.$transaction(async (tx) => {
    const { expired } =
      isMobileMoneyBuy(trade) && !mismatch
        ? await applyOrderToCharge(
            tx,
            trade,
            {
              deposit: record.mobileMoneyDeposit,
              unpaid: mapping.status === TransactionStatus.PENDING,
            },
            now,
          )
        : { expired: false };
    const target = expired ? TransactionStatus.CANCELLED : mapping.status;
    let moved = false;
    if (target !== null && RANK[target] > 0) {
      const { count } = await tx.cryptoTradeTransaction.updateMany({
        where: {
          id: trade.id,
          type: TransactionType.BUY_CRYPTO,
          status: { in: statusesBelow(target) },
        },
        data: {
          status: target,
          ...(target === TransactionStatus.COMPLETED
            ? { completed: true, completedAt: now }
            : {}),
          cryptoResponse: payoutJson(record),
        },
      });
      moved = count === 1;
    }

    const current = await tx.cryptoTradeTransaction.findUniqueOrThrow({
      where: { id: trade.id },
      select: { status: true, needsReview: true, reviewReason: true },
    });

    let review: ReviewReason | null =
      mapping.kind === 'review' ? mapping.reason : null;
    if (
      !review &&
      target !== null &&
      isFinalTradeStatus(target) &&
      isFinalTradeStatus(current.status) &&
      current.status !== target
    ) {
      review = 'conflicting-final-status';
    }
    if (
      !review &&
      paid &&
      record.status !== 'refunded' &&
      (current.status === TransactionStatus.CANCELLED ||
        current.status === TransactionStatus.FAILED)
    ) {
      review = 'buy-paid-after-closed';
    }
    const flagged = review
      ? await flagTradeForReview(tx, trade.id, review)
      : false;

    // Only what Quidax's API said, for the person reviewing and for support. Never a webhook body.
    await tx.cryptoTradeTransaction.update({
      where: { id: trade.id },
      data: {
        providerStatus: record.status,
        providerSyncedAt: now,
        ...(paid
          ? { fee: depositFee(record.mobileMoneyDeposit) ?? undefined }
          : {}),
      },
    });
    return { status: current.status, moved, review, flagged };
  });

  const line = `quidax buy ${trade.reference} (${trade.sequenceId ?? 'no merchant ref'}) quidax=${record.status}${mismatch ? ` mismatch=${mismatch}` : ''} status=${outcome.status}`;
  if (outcome.flagged)
    logger.warn(`${line}: flagged for review (${outcome.review})`);
  else if (outcome.moved) logger.log(`${line}: moved`);

  const kind = outcome.moved ? NOTIFY_ON[outcome.status] : undefined;
  if (kind) {
    await bestEffort(
      logger,
      `Buy ${kind} notification for ${trade.reference}`,
      () =>
        notifications.notify({ kind, userId: trade.userId, tradeId: trade.id }),
    );
  }
  return {
    status: outcome.status,
    moved: outcome.moved,
    review: outcome.review,
  };
}

function payoutJson(record: QuidaxOnRampRecord): Prisma.InputJsonObject {
  return {
    status: record.status,
    ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
    ...(record.cryptoPayout
      ? {
          cryptoPayout: {
            status: record.cryptoPayout.status,
            transactionHash: record.cryptoPayout.transactionHash,
            amount: record.cryptoPayout.amount,
          },
        }
      : {}),
    ...(record.fiatDeposit
      ? {
          fiatDeposit: {
            status: record.fiatDeposit.status,
            amount: record.fiatDeposit.amount,
          },
        }
      : {}),
    ...(record.mobileMoneyDeposit
      ? {
          mobileMoneyDeposit: {
            status: record.mobileMoneyDeposit.status,
            amount: record.mobileMoneyDeposit.amount,
            fee: record.mobileMoneyDeposit.fee,
          },
        }
      : {}),
  };
}

/** Re-fetches the order by OUR stored merchant reference and applies it. Never throws for a provider problem. */
export async function syncQuidaxBuy(
  deps: QuidaxBuyDeps & { quidax: Pick<QuidaxService, 'getOnRampTransaction'> },
  trade: CryptoTradeTransaction,
  now = new Date(),
): Promise<SyncResult<BuyApplyResult>> {
  if (!trade.sequenceId)
    return { kind: 'unclear', reason: 'no-merchant-reference' };
  const lookup = await deps.quidax.getOnRampTransaction(trade.sequenceId);
  switch (lookup.kind) {
    case 'found':
      return {
        kind: 'applied',
        result: await applyQuidaxBuyRecord(deps, trade, lookup.record, now),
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
