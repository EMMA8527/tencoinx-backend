import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type CryptoTradeTransaction,
  CryptoSaleState,
  type CryptoTransaction,
  type CryptoWallet,
  type FiatTransaction,
  type PendingCharge,
  PendingChargeStatus,
  Prisma,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';
import type Redis from 'ioredis';
import { reconcileConfig } from '../../config/env.config';
import { PrismaService } from '../../prisma/prisma.service';
import { REDIS_CLIENT } from '../../redis/redis.constants';
import { acquireLease } from '../../redis/redis-lock';
import { isOurTransferReference } from '../../services/flutterwave/flutterwave-reference';
import { FlutterWaveService } from '../../services/flutterwave/flutterwave.service';
import type {
  FlutterWaveTransferLookup,
  FlutterWaveVerifiedTransfer,
} from '../../services/flutterwave/flutterwave.types';
import { NotificationService } from '../../services/notification/notification.service';
import { bestEffort } from '../../utils/best-effort.util';
import { redactForLog } from '../../utils/text.util';
import {
  CRYPTO_TX_STATUS,
  lockCryptoWallet,
} from '../crypto/lib/crypto-wallet-lock';
import { applyWalletEvent } from '../crypto/lib/openxswitch-webhook';
import {
  compareChains,
  OpenXSwitchChains,
  type ChainIndex,
} from '../../services/openxswitch/openxswitch-chains';
import {
  walletEventFromApi,
  type KnownApiTransaction,
} from '../crypto/lib/openxswitch-verified';
import type { OpenXSwitchLib } from '../crypto/lib/openxswitchlib';
import { isFinalTradeStatus } from '../crypto/lib/quidax-buy';
import { TradeProviders } from '../crypto/trading/trade-providers.service';
import {
  applySaleSendOutcome,
  isFinalSaleState,
  notifySaleSendOutcome,
  SALE_SENT_AFTER_FAILED,
} from '../crypto/lib/crypto-sale';
import {
  closePendingCharge,
  creditVerifiedCharge,
  FLUTTERWAVE,
  pendingChargeStatusFor,
} from '../webhook/charge-deposit';
import { classifyChargeStatus } from '../webhook/charge-status';
import { PayTxMethod } from '../pay/constants/pay.enums';
import {
  applyVerifiedTransfer,
  closeFiatWithdrawal,
} from '../pay/ledger/fiat-withdrawal';
import {
  parseApiTransaction,
  type ApiTransaction,
} from './openxswitch-transaction';
import {
  flagCryptoForReview,
  flagFiatForReview,
  flagTradeForReview,
  type ReviewReason,
} from './review';

export type { ReviewReason };

/**
 * One run at a time across every instance. The lease is renewed after every row, so a slow run keeps it; a run that
 * cannot renew it (expired, or Redis unreachable) stops. Settling is claim-once either way.
 */
const RUN_LOCK_KEY = 'reconcile:withdrawals:lock';
const RUN_LOCK_TTL_MS = 10 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** What the provider says about one withdrawal. */
type ProviderView<T> =
  | { kind: 'found'; record: T }
  /** A definite, well-formed answer that it holds nothing for our reference. */
  | { kind: 'none' }
  /** The id we stored names a record that is not this withdrawal's. It will not fix itself: a person must look. */
  | { kind: 'foreign'; reason: ReviewReason }
  /** Anything else: an error, a timeout, an odd answer. Never acted on; looked at again later. */
  | { kind: 'unclear'; reason: string };

/** What one look at one row decided. Only `retry` rows are looked at again, after a backoff. */
type Verdict =
  | {
      kind: 'closed';
      action:
        | 'completed'
        | 'refunded'
        | 'failed'
        | 'cancelled'
        | 'credited'
        | 'parked'
        | 'already-closed';
      detail?: string;
    }
  | {
      kind: 'retry';
      action: 'left-open' | 'left-unclear' | 'left-young' | 'error';
      detail: string;
      /** The next look is due no later than this (a young "no record" matures then). */
      dueBy?: Date;
      /** B79: this look found the withdrawal final with no balance line to settle it with. */
      noBalance?: true;
    }
  | { kind: 'review'; reason: ReviewReason; detail?: string };

export type ReconcileAction =
  | 'completed'
  | 'refunded'
  | 'failed'
  | 'cancelled'
  | 'credited'
  | 'parked'
  | 'left-open'
  | 'left-unclear'
  | 'left-young'
  | 'left-needs-review'
  | 'already-closed'
  | 'error';

type Counts = Partial<Record<ReconcileAction, number>>;

export type ReconcileSummary =
  | { ran: false; reason: 'another run holds the lock' }
  | {
      ran: true;
      fiat: Counts;
      crypto: Counts;
      /** Quidax buys (B70). */
      buy: Counts;
      /** Quidax sales (B26). */
      sale: Counts;
      /** Flutterwave charges seen but not final (B73/B78). */
      charge: Counts;
      /** Set when the run stopped early because it could no longer hold the run lock. */
      stopped: 'lease-lost' | null;
    };

/** Renews the run lock; false means stop now. */
type KeepAlive = () => Promise<boolean>;

type CryptoRow = CryptoTransaction & { cryptoWallet: CryptoWallet };
type ScanRow = {
  id: string;
  nextReconcileAt: Date;
  reconcileAttempts: number;
  reconcileNoBalanceLooks?: number;
  reviewReason?: string | null;
};

/**
 * The sales the requery looks at: not with a person, or flagged `sale-sent-after-failed` (F1). Such a sale was reopened
 * because its crypto left after we failed it, and only Quidax's record can say where it ended; the person reviewing
 * needs that record, so the requery keeps fetching it (with backoff, never capped) until the sale is final.
 */
const SALE_SCAN_REVIEWABLE = {
  OR: [{ needsReview: false }, { reviewReason: SALE_SENT_AFTER_FAILED }],
} satisfies Prisma.CryptoTradeTransactionWhereInput;
type Cursor = { nextReconcileAt: Date; id: string } | null;
type Kind = 'fiat' | 'crypto' | 'buy' | 'sale' | 'charge';
type ScanResult = { counts: Counts; stopped: 'lease-lost' | null };
const NOT_RUN: ScanResult = { counts: {}, stopped: null };
type ReconcileSettings = ReturnType<typeof reconcileConfig>;

/**
 * The wait before look number `attempt + 1`, after `attempt` inconclusive ones: base x 2^(attempt - 1), capped at max.
 * O(1); the exponent is bounded so a huge attempt count cannot overflow to Infinity.
 */
export function reconcileBackoffMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
): number {
  const exponent = Math.min(Math.max(attempt, 1) - 1, 30);
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

/**
 * B35: closes withdrawals whose outcome we never learnt (a lost answer, a missed webhook, a refusal followed by a
 * database error while refunding). Runs every few minutes from the reconcile-queue.
 *
 * The safety rule. Money is returned only when the provider says so, or when it provably never received the request:
 *  - Flutterwave FAILED refunds and SUCCESSFUL completes, through applyVerifiedTransfer, the webhook's own path.
 *  - Flutterwave holding no transfer with our reference refunds only when ALL hold: RECONCILE_REFUND_ON_NOT_FOUND is on
 *    (off by default until the sandbox check, B25/B48); the lookup was by reference over an explicit date window (we never
 *    got a transfer id back); Flutterwave answered with an empty list; it is a bank transfer; the keys in use are the
 *    ones the payout was sent with (providerAccount); and the withdrawal is older than RECONCILE_NOT_FOUND_AFTER_HOURS
 *    (at least 24h). Otherwise "no record" sends the row to a person. Mobile money goes through /direct-transfers (B25),
 *    which we have not confirmed the v3 lookup sees, so "not found" there proves nothing.
 *  - Anything else (errors, timeouts, NEW/PENDING) is looked at again with exponential backoff; what cannot fix itself
 *    (a mismatched amount, a transfer id naming someone else's transfer) is flagged needsReview and leaves the scan.
 *  - OpenXSwitch success and failed (cancelled, rejected and expired included, B41) go through applyWalletEvent, the
 *    webhook's own path, with a fresh balance; a status we do not know flags the row for a person. A pending withdrawal
 *    OpenXSwitch has no record of (by our refId) after the same age is marked failed only when the keys in use are the
 *    ones it was sent with (providerAccount, B62); otherwise it goes to a person, because another account's empty list
 *    proves nothing. Failing it only releases our hold: OpenXSwitch holds the coins and reports the balance, and a later
 *    success event still completes the row.
 *
 *
 * The same run also settles three things that are not withdrawals, with the same scan, backoff and review machinery:
 *  - Crypto buys (B70) still PENDING or PROCESSING are re-fetched from the provider saved on them and moved by its
 *    syncBuy, the webhook's own path (YC1). An open trade whose provider this build does not have goes to a person; the
 *    scans have no provider filter, so none is ever skipped. A buy still open after RECONCILE_MAX_ATTEMPTS looks goes to a person (it keeps counting toward limits).
 *  - Crypto sales (B26, D-011) still PENDING or PROCESSING are re-fetched the same way and moved by its syncSale, the
 *    sell webhook's own path; the state only moves forward (crypto-sale.ts). A sale not
 *    finished after RECONCILE_MAX_ATTEMPTS looks goes to a person, never dropped. The sale's crypto send is an ordinary
 *    WITHDRAW row, settled above with the other withdrawals; failing it fails the sale in the same transaction. A sale
 *    never touches the fiat ledger: the provider pays the customer's bank account directly.
 *  - Flutterwave charges recorded as not final (B73/B78, pending_charges) are verified again; a successful one is credited
 *    through creditVerifiedCharge, the webhook's own claim-once path; a final failure closes the record; one still open
 *    after RECONCILE_MAX_ATTEMPTS looks goes to a person.
 *
 * Every write is claim-once, so overlapping runs, a webhook arriving mid-run, or a retried job settle a row once.
 * Work per run is bounded: pages of RECONCILE_BATCH_SIZE rows that are due, at most RECONCILE_MAX_ROWS_PER_RUN rows, in
 * due order, so a row that keeps failing waits its backoff and cannot starve the others.
 */
@Injectable()
export class WithdrawalReconcilerService {
  private readonly logger = new Logger(WithdrawalReconcilerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly flutterWave: FlutterWaveService,
    private readonly notifications: NotificationService,
    @Inject('OpenXSwitchLib') private readonly openXSwitch: OpenXSwitchLib,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly tradeProviders: TradeProviders,
    private readonly chains: OpenXSwitchChains,
  ) {}

  async runOnce(now = new Date()): Promise<ReconcileSummary> {
    const lease = await acquireLease(this.redis, RUN_LOCK_KEY, RUN_LOCK_TTL_MS);
    if (!lease) {
      this.logger.log('reconcile skipped: another run holds the lock');
      return { ran: false, reason: 'another run holds the lock' };
    }
    const keepAlive: KeepAlive = () =>
      lease.extend(RUN_LOCK_TTL_MS).catch((error: unknown) => {
        this.logger.error(
          `reconcile lock renewal failed, stopping the run: ${redactForLog(error)}`,
        );
        return false;
      });
    try {
      return { ran: true, ...(await this.reconcileAll(now, keepAlive)) };
    } finally {
      await lease.release().catch((error: unknown) => {
        this.logger.warn(
          `reconcile lock release failed (it expires on its own): ${redactForLog(error)}`,
        );
      });
    }
  }

  /** The run without the lock. Public so a test can prove that two unlocked runs still settle each row once. */
  async reconcileAll(
    now: Date,
    keepAlive: KeepAlive = () => Promise.resolve(true),
  ) {
    const config = reconcileConfig();
    const fiat = await this.scan<FiatTransaction>(
      'fiat',
      now,
      config,
      keepAlive,
      (cursor, take) =>
        this.prisma.fiatTransaction.findMany({
          where: {
            type: TransactionType.WITHDRAW,
            status: {
              in: [TransactionStatus.PENDING, TransactionStatus.PROCESSING],
            },
            ...this.dueWhere(now, config, cursor),
          },
          orderBy: [{ nextReconcileAt: 'asc' }, { id: 'asc' }],
          take,
        }),
      (row) => this.reconcileFiatRow(row, now, config),
    );
    const crypto =
      fiat.stopped === null
        ? await this.scan<CryptoRow>(
            'crypto',
            now,
            config,
            keepAlive,
            (cursor, take) =>
              this.prisma.cryptoTransaction.findMany({
                where: {
                  type: TransactionType.WITHDRAW,
                  status: CRYPTO_TX_STATUS.PENDING,
                  ...this.dueWhere(now, config, cursor),
                },
                include: { cryptoWallet: true },
                orderBy: [{ nextReconcileAt: 'asc' }, { id: 'asc' }],
                take,
              }),
            (row) => this.reconcileCryptoRow(row, now, config),
          )
        : { counts: {}, stopped: fiat.stopped };
    const buy =
      crypto.stopped === null
        ? await this.scan<CryptoTradeTransaction>(
            'buy',
            now,
            config,
            keepAlive,
            (cursor, take) =>
              this.prisma.cryptoTradeTransaction.findMany({
                where: {
                  type: TransactionType.BUY_CRYPTO,
                  status: {
                    in: [
                      TransactionStatus.PENDING,
                      TransactionStatus.PROCESSING,
                    ],
                  },
                  ...this.dueWhere(now, config, cursor),
                },
                orderBy: [{ nextReconcileAt: 'asc' }, { id: 'asc' }],
                take,
              }),
            (row) => this.reconcileBuyRow(row, now),
          )
        : NOT_RUN;
    // B26: sales not final and not with a person are re-fetched from their provider (syncSale, the webhook's own path).
    // Their status is derived from the sale state: PENDING while the crypto is on its way, PROCESSING once Quidax has it.
    const sale =
      buy.stopped === null && crypto.stopped === null
        ? await this.scan<CryptoTradeTransaction>(
            'sale',
            now,
            config,
            keepAlive,
            (cursor, take) =>
              this.prisma.cryptoTradeTransaction.findMany({
                where: {
                  type: TransactionType.SELL_CRYPTO,
                  status: {
                    in: [
                      TransactionStatus.PENDING,
                      TransactionStatus.PROCESSING,
                    ],
                  },
                  // F1: a reopened sale is flagged for a person AND still looked at, so Quidax's record keeps reaching it.
                  // AND, not a spread: the cursor condition is an OR of its own.
                  AND: [SALE_SCAN_REVIEWABLE],
                  ...this.dueWindow(now, config, cursor),
                },
                orderBy: [{ nextReconcileAt: 'asc' }, { id: 'asc' }],
                take,
              }),
            (row) => this.reconcileSaleRow(row, now),
          )
        : NOT_RUN;
    const charge =
      sale.stopped === null && buy.stopped === null && crypto.stopped === null
        ? await this.scan<PendingCharge>(
            'charge',
            now,
            config,
            keepAlive,
            (cursor, take) =>
              this.prisma.pendingCharge.findMany({
                where: {
                  provider: FLUTTERWAVE,
                  status: PendingChargeStatus.OPEN,
                  nextReconcileAt: { lte: now },
                  ...this.afterCursor(cursor),
                },
                orderBy: [{ nextReconcileAt: 'asc' }, { id: 'asc' }],
                take,
              }),
            (row) => this.reconcileChargeRow(row),
          )
        : NOT_RUN;
    const stopped =
      fiat.stopped ??
      crypto.stopped ??
      buy.stopped ??
      sale.stopped ??
      charge.stopped;
    this.logger.log(
      `reconcile done fiat=${JSON.stringify(fiat.counts)} crypto=${JSON.stringify(crypto.counts)} buy=${JSON.stringify(buy.counts)} sale=${JSON.stringify(sale.counts)} charge=${JSON.stringify(charge.counts)}${stopped ? ` stopped=${stopped}` : ''}`,
    );
    return {
      fiat: fiat.counts,
      crypto: crypto.counts,
      buy: buy.counts,
      sale: sale.counts,
      charge: charge.counts,
      stopped,
    };
  }

  /**
   * Open withdrawals, old enough, not waiting on a person, and due; strictly after the cursor in (nextReconcileAt, id)
   * order. Served by the (type, status, needsReview, nextReconcileAt, id) index.
   */
  private dueWhere(
    now: Date,
    config: ReconcileSettings,
    cursor: Cursor,
  ): Prisma.FiatTransactionWhereInput &
    Prisma.CryptoTransactionWhereInput &
    Prisma.CryptoTradeTransactionWhereInput {
    return { needsReview: false, ...this.dueWindow(now, config, cursor) };
  }

  /** dueWhere without the review condition: old enough, due, and after the cursor. */
  private dueWindow(now: Date, config: ReconcileSettings, cursor: Cursor) {
    return {
      nextReconcileAt: { lte: now },
      createdAt: { lt: new Date(now.getTime() - config.staleAfterMs) },
      ...this.afterCursor(cursor),
    };
  }

  /** Strictly after the cursor in (nextReconcileAt, id) order. */
  private afterCursor(cursor: Cursor) {
    return cursor
      ? {
          OR: [
            { nextReconcileAt: { gt: cursor.nextReconcileAt } },
            { nextReconcileAt: cursor.nextReconcileAt, id: { gt: cursor.id } },
          ],
        }
      : {};
  }

  /** Pages through due rows, applies each verdict, renews the lease after every row. O(rows) provider calls, bounded. */
  private async scan<Row extends ScanRow>(
    kind: Kind,
    now: Date,
    config: ReconcileSettings,
    keepAlive: KeepAlive,
    fetchPage: (cursor: Cursor, take: number) => Promise<Row[]>,
    look: (row: Row) => Promise<Verdict>,
  ): Promise<ScanResult> {
    const counts: Counts = {};
    let cursor: Cursor = null;
    let seen = 0;
    while (seen < config.maxRowsPerRun) {
      const rows = await fetchPage(
        cursor,
        Math.min(config.batchSize, config.maxRowsPerRun - seen),
      );
      if (!rows.length) break;

      for (const row of rows) {
        const verdict = await look(row).catch(
          (error: unknown): Verdict => ({
            kind: 'retry',
            action: 'error',
            detail: redactForLog(error),
          }),
        );
        const action = await this.applyVerdict(kind, row, verdict, now, config);
        counts[action] = (counts[action] ?? 0) + 1;
        if (!(await keepAlive())) return { counts, stopped: 'lease-lost' };
      }
      seen += rows.length;
      const last = rows[rows.length - 1];
      cursor = { nextReconcileAt: last.nextReconcileAt, id: last.id };
    }
    return { counts, stopped: null };
  }

  /** Logs the verdict and records what it means for the next scan: nothing, a later look, or a person. */
  private async applyVerdict(
    kind: Kind,
    row: ScanRow,
    verdict: Verdict,
    now: Date,
    config: ReconcileSettings,
  ): Promise<ReconcileAction> {
    const line = (action: string, detail?: string) =>
      `reconcile ${kind} withdrawal=${row.id} action=${action}${detail ? ` ${detail}` : ''}`;

    switch (verdict.kind) {
      case 'closed':
        this.logger.log(line(verdict.action, verdict.detail));
        return verdict.action;

      case 'retry': {
        const attempt = row.reconcileAttempts + 1;
        const capped = this.capReached(kind, row, verdict, attempt, config);
        if (capped) {
          return this.applyVerdict(
            kind,
            row,
            {
              kind: 'review',
              reason: capped,
              detail: `${verdict.detail} attempt=${attempt}`,
            },
            now,
            config,
          );
        }
        const backoffDue = new Date(
          now.getTime() +
            reconcileBackoffMs(
              attempt,
              config.backoffBaseMs,
              config.backoffMaxMs,
            ),
        );
        const nextAt =
          verdict.dueBy && verdict.dueBy < backoffDue
            ? verdict.dueBy
            : backoffDue;
        await this.scheduleNextLook(kind, row.id, nextAt, verdict.noBalance);
        const detail = `${verdict.detail} attempt=${attempt} next=${nextAt.toISOString()}`;
        if (verdict.action === 'error')
          this.logger.error(line('error', detail));
        else this.logger.log(line(verdict.action, detail));
        return verdict.action;
      }

      case 'review': {
        const flagged = await this.flagForReview(kind, row.id, verdict.reason);
        // Logged once, when the flag is set: the row then leaves the scan.
        if (flagged) {
          this.logger.warn(
            line(
              'needs-review',
              `reason=${verdict.reason}${verdict.detail ? ` ${verdict.detail}` : ''}`,
            ),
          );
        }
        return 'left-needs-review';
      }

      default: {
        const unreachable: never = verdict;
        throw new Error(`Unhandled verdict ${JSON.stringify(unreachable)}`);
      }
    }
  }

  /**
   * The review reason when this inconclusive look is one too many, else null. Buys and charges stop after
   * RECONCILE_MAX_ATTEMPTS looks; a crypto withdrawal after RECONCILE_NO_BALANCE_MAX_LOOKS looks that found it final with
   * no balance line (B79). Fiat and other crypto looks keep their backoff, as before. O(1).
   */
  private capReached(
    kind: Kind,
    row: ScanRow,
    verdict: Extract<Verdict, { kind: 'retry' }>,
    attempt: number,
    config: ReconcileSettings,
  ): ReviewReason | null {
    switch (kind) {
      case 'sale':
        // F1: a reopened sale is with a person already; it keeps its backoff instead of a second flag.
        if (row.reviewReason === SALE_SENT_AFTER_FAILED) return null;
        return attempt >= config.maxAttempts
          ? 'still-open-after-max-attempts'
          : null;
      case 'buy':
      case 'charge':
        return attempt >= config.maxAttempts
          ? 'still-open-after-max-attempts'
          : null;
      case 'crypto':
        return verdict.noBalance &&
          (row.reconcileNoBalanceLooks ?? 0) + 1 >= config.noBalanceMaxLooks
          ? 'no-balance-after-max-looks'
          : null;
      case 'fiat':
        return null;
      default: {
        const unreachable: never = kind;
        throw new Error(`Unhandled reconcile kind ${String(unreachable)}`);
      }
    }
  }

  private async scheduleNextLook(
    kind: Kind,
    id: string,
    nextReconcileAt: Date,
    noBalance = false,
  ): Promise<void> {
    const where = { id, needsReview: false };
    const data = { reconcileAttempts: { increment: 1 }, nextReconcileAt };
    switch (kind) {
      case 'fiat':
        await this.prisma.fiatTransaction.updateMany({ where, data });
        return;
      case 'crypto':
        await this.prisma.cryptoTransaction.updateMany({
          where,
          data: noBalance
            ? { ...data, reconcileNoBalanceLooks: { increment: 1 } }
            : data,
        });
        return;
      case 'buy':
        await this.prisma.cryptoTradeTransaction.updateMany({ where, data });
        return;
      case 'sale':
        await this.prisma.cryptoTradeTransaction.updateMany({
          where: { id, ...SALE_SCAN_REVIEWABLE },
          data,
        });
        return;
      case 'charge':
        await this.prisma.pendingCharge.updateMany({
          where: { id, status: PendingChargeStatus.OPEN },
          data,
        });
        return;
      default: {
        const unreachable: never = kind;
        throw new Error(`Unhandled reconcile kind ${String(unreachable)}`);
      }
    }
  }

  /** True when this call set the flag (it was not set before). */
  private async flagForReview(
    kind: Kind,
    id: string,
    reviewReason: ReviewReason,
  ): Promise<boolean> {
    switch (kind) {
      case 'fiat':
        return flagFiatForReview(this.prisma, id, reviewReason);
      case 'crypto':
        return flagCryptoForReview(this.prisma, id, reviewReason);
      case 'buy':
      case 'sale':
        return flagTradeForReview(this.prisma, id, reviewReason);
      case 'charge': {
        const { count } = await this.prisma.pendingCharge.updateMany({
          where: { id, status: PendingChargeStatus.OPEN },
          data: {
            status: PendingChargeStatus.NEEDS_REVIEW,
            reviewReason,
            closedAt: new Date(),
          },
        });
        return count === 1;
      }
      default: {
        const unreachable: never = kind;
        throw new Error(`Unhandled reconcile kind ${String(unreachable)}`);
      }
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Fiat (Flutterwave)
  // -------------------------------------------------------------------------------------------------------------------

  private async reconcileFiatRow(
    row: FiatTransaction,
    now: Date,
    config: ReconcileSettings,
  ): Promise<Verdict> {
    const view = await this.lookupFiat(row, now);

    switch (view.kind) {
      case 'found': {
        const applied = await applyVerifiedTransfer(
          this.settlementDeps(),
          row,
          view.record,
        );
        switch (applied.outcome) {
          case 'settled':
            return {
              kind: 'closed',
              action: applied.result === 'completed' ? 'completed' : 'refunded',
              detail: `transfer=${view.record.id}`,
            };
          case 'open':
            return {
              kind: 'retry',
              action: 'left-open',
              detail: `status=${applied.status}`,
            };
          case 'mismatch':
            return { kind: 'review', reason: 'amount-or-currency-mismatch' };
          case 'already-closed':
            return applied.paidAfterRefund
              ? { kind: 'review', reason: 'paid-after-refund' }
              : { kind: 'closed', action: 'already-closed' };
          default: {
            const unreachable: never = applied;
            throw new Error(
              `Unhandled transfer outcome ${JSON.stringify(unreachable)}`,
            );
          }
        }
      }

      case 'none':
        return this.fiatHasNoRecord(row, now, config);

      case 'foreign':
        return { kind: 'review', reason: view.reason };

      case 'unclear':
        return {
          kind: 'retry',
          action: 'left-unclear',
          detail: `reason=${view.reason}`,
        };

      default: {
        const unreachable: never = view;
        throw new Error(
          `Unhandled provider view ${JSON.stringify(unreachable)}`,
        );
      }
    }
  }

  /** Flutterwave listed nothing for our reference. Refunds only when every condition in the class comment holds. */
  private async fiatHasNoRecord(
    row: FiatTransaction,
    now: Date,
    config: ReconcileSettings,
  ): Promise<Verdict> {
    const maturesAt = new Date(
      row.createdAt.getTime() + config.notFoundAfterMs,
    );
    if (now < maturesAt) {
      return {
        kind: 'retry',
        action: 'left-young',
        detail: 'provider=no-record',
        dueBy: maturesAt,
      };
    }
    const ageHours = `ageHours=${Math.floor((now.getTime() - row.createdAt.getTime()) / 3_600_000)}`;
    if (row.method !== PayTxMethod.BANK_TRANSFER) {
      return {
        kind: 'review',
        reason: 'no-record-not-a-bank-transfer',
        detail: `method=${row.method} ${ageHours}`,
      };
    }
    if (!config.refundOnNotFound) {
      return {
        kind: 'review',
        reason: 'no-record-refund-disabled',
        detail: ageHours,
      };
    }
    if (!row.providerAccount) {
      return { kind: 'review', reason: 'provider-account-unknown' };
    }
    const currentAccount = await this.flutterWave.accountFingerprint();
    if (row.providerAccount !== currentAccount) {
      // Today's keys ask another account or mode: its empty list says nothing about the account the payout went to.
      return { kind: 'review', reason: 'provider-account-changed' };
    }

    const closed = await closeFiatWithdrawal(this.settlementDeps(), row, {
      result: 'failed',
      message:
        'Flutterwave has no record of this transfer: it was never received, so the amount was returned',
    });
    return {
      kind: 'closed',
      action: closed ? 'refunded' : 'already-closed',
      detail: 'reason=provider-has-no-record',
    };
  }

  /**
   * By the transfer id when we have it (then a missing transfer is unclear, never "none": it existed, and one naming
   * another reference is for a person). Otherwise by our reference over an explicit window from a day before the
   * withdrawal to a day past now (whole UTC days; the margin covers Flutterwave's own time zone). Only that path can say
   * "none".
   */
  private async lookupFiat(
    row: FiatTransaction,
    now: Date,
  ): Promise<ProviderView<FlutterWaveVerifiedTransfer>> {
    try {
      if (row.providerTransactionId) {
        const transfer = await this.flutterWave.getTransfer(
          row.providerTransactionId,
        );
        return isOurTransferReference(transfer.reference, row.reference)
          ? { kind: 'found', record: transfer }
          : {
              kind: 'foreign',
              reason: 'transfer-id-points-at-another-reference',
            };
      }
      const lookup: FlutterWaveTransferLookup =
        await this.flutterWave.findTransferByReference(row.reference, {
          from: new Date(row.createdAt.getTime() - DAY_MS),
          to: new Date(now.getTime() + DAY_MS),
        });
      switch (lookup.kind) {
        case 'found':
          return { kind: 'found', record: lookup.transfer };
        case 'none':
          return { kind: 'none' };
        case 'unclear':
          return {
            kind: 'unclear',
            reason: lookup.reason.replace(/\s+/g, '-'),
          };
        default: {
          const unreachable: never = lookup;
          throw new Error(`Unhandled lookup ${JSON.stringify(unreachable)}`);
        }
      }
    } catch (error) {
      return {
        kind: 'unclear',
        reason: `lookup-error:${redactForLog(error).replace(/\s+/g, '-')}`,
      };
    }
  }

  private settlementDeps() {
    return {
      prisma: this.prisma,
      notifications: this.notifications,
      logger: this.logger,
    };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Crypto (OpenXSwitch)
  // -------------------------------------------------------------------------------------------------------------------

  private async reconcileCryptoRow(
    row: CryptoRow,
    now: Date,
    config: ReconcileSettings,
  ): Promise<Verdict> {
    const view = await this.lookupCrypto(row);

    switch (view.kind) {
      case 'unclear':
        return {
          kind: 'retry',
          action: 'left-unclear',
          detail: `reason=${view.reason}`,
        };

      case 'foreign':
        return { kind: 'review', reason: view.reason };

      case 'none': {
        const maturesAt = new Date(
          row.createdAt.getTime() + config.notFoundAfterMs,
        );
        if (now < maturesAt) {
          return {
            kind: 'retry',
            action: 'left-young',
            detail: 'provider=no-record',
            dueBy: maturesAt,
          };
        }
        // B62: only the account the withdrawal was sent with can say it never arrived.
        if (!row.providerAccount) {
          return { kind: 'review', reason: 'provider-account-unknown' };
        }
        if (
          row.providerAccount !== (await this.openXSwitch.accountFingerprint())
        ) {
          return { kind: 'review', reason: 'provider-account-changed' };
        }
        const failed = await this.failUnsentCryptoWithdrawal(row);
        return {
          kind: 'closed',
          action: failed ? 'failed' : 'already-closed',
          detail: 'reason=provider-has-no-record',
        };
      }

      case 'found': {
        const tx = view.record;
        switch (tx.status) {
          case CRYPTO_TX_STATUS.PENDING:
            return {
              kind: 'retry',
              action: 'left-open',
              detail: 'status=pending',
            };
          case 'unknown':
            return {
              kind: 'review',
              reason: 'unknown-provider-status',
              detail: `status=${tx.rawStatus ?? 'none'}`,
            };
          case CRYPTO_TX_STATUS.SUCCESS:
          case CRYPTO_TX_STATUS.FAILED:
            return this.applyCryptoOutcome(row, { ...tx, status: tx.status });
          default: {
            const unreachable: never = tx.status;
            throw new Error(`Unhandled crypto status ${String(unreachable)}`);
          }
        }
      }

      default: {
        const unreachable: never = view;
        throw new Error(
          `Unhandled provider view ${JSON.stringify(unreachable)}`,
        );
      }
    }
  }

  /**
   * A final answer from OpenXSwitch, applied through the webhook's own path. B81 / M-1(c): as in the webhook, a
   * transaction whose chain is not the wallet's is never applied:
   * - a chain the list does not know (`unknown`) asks for a fresh list and is looked at again later (retry with backoff),
   *   since a newly listed chain is not a mismatch;
   * - a chain that resolves elsewhere (`different`, I2: also when the wallet's own chain has left the list) or that names
   *   more than one chain (`ambiguous`) goes to a person, and the withdrawal keeps its hold.
   * B2.4 F-B: one list snapshot for the item: the chain comparison and the balance line are judged under the same list.
   * A list we cannot get leaves the item unclear (retried with backoff), whatever its status.
   */
  private async applyCryptoOutcome(
    row: CryptoRow,
    tx: KnownApiTransaction,
  ): Promise<Verdict> {
    const unclear = (reason: string, error: unknown): Verdict => ({
      kind: 'retry',
      action: 'left-unclear',
      detail: `reason=${reason}:${redactForLog(error).replace(/\s+/g, '-')}`,
    });
    let index: ChainIndex;
    try {
      index = await this.chains.snapshot();
    } catch (error) {
      return unclear('chain-list-unavailable', error);
    }
    if (tx.blockchain) {
      // B2.3 F1: no text shortcut; both texts are looked up, ambiguity first (compareChains).
      const comparison = compareChains(
        index,
        row.cryptoWallet.chain,
        tx.blockchain,
      );
      switch (comparison) {
        case 'same':
          break;
        case 'unknown':
          this.chains.requestRefresh();
          return {
            kind: 'retry',
            action: 'left-unclear',
            detail: `reason=chain-not-listed wallet=${row.cryptoWallet.chain} provider=${tx.blockchain}`,
          };
        case 'different':
        case 'ambiguous':
          return {
            kind: 'review',
            reason: 'chain-mismatch',
            detail: `wallet=${row.cryptoWallet.chain} provider=${tx.blockchain} comparison=${comparison}`,
          };
        default: {
          const unreachable: never = comparison;
          throw new Error(`Unhandled chain comparison ${String(unreachable)}`);
        }
      }
    }
    let event: Awaited<ReturnType<typeof walletEventFromApi>>;
    try {
      event = await walletEventFromApi(this.openXSwitch, index, tx, {
        walletId: row.cryptoWallet.walletId,
        walletChain: row.cryptoWallet.chain,
        queryChain: tx.blockchain ?? row.cryptoWallet.chain,
        ownReference: row.reference,
      });
    } catch (error) {
      return unclear('balance-lookup-failed', error);
    }
    if (!event) {
      return {
        kind: 'retry',
        action: 'left-unclear',
        detail: 'reason=no-balance-for-token',
        noBalance: true,
      };
    }
    const outcome = await applyWalletEvent(
      {
        prisma: this.prisma,
        logger: this.logger,
        notifications: this.notifications,
      },
      row.cryptoWallet,
      event,
    );
    switch (outcome.kind) {
      case 'moved':
        return {
          kind: 'closed',
          action:
            tx.status === CRYPTO_TX_STATUS.SUCCESS ? 'completed' : 'failed',
          detail: `provider=${tx.id}`,
        };
      case 'unchanged':
        return { kind: 'closed', action: 'already-closed' };
      // Deposit outcomes: this path only applies our own withdrawals (lookupCrypto keeps outgoing transactions). Should
      // one ever come back, the row goes to a person rather than be treated as closed.
      case 'record-conflict':
      case 'held-for-review':
        return {
          kind: 'review',
          reason: 'record-conflict',
          detail: `outcome=${outcome.kind}`,
        };
      default: {
        const unreachable: never = outcome;
        throw new Error(
          `Unhandled wallet event outcome ${JSON.stringify(unreachable)}`,
        );
      }
    }
  }

  /**
   * By OpenXSwitch's id when we have it; otherwise by our reference (sent as refId), keeping only the transaction whose
   * idempotencyKey is this row's id. A transaction for another wallet, token or direction is never ours: by id it goes to
   * a person, in a list it makes the answer unclear (never "none": the list was not empty).
   */
  private async lookupCrypto(
    row: CryptoRow,
  ): Promise<ProviderView<ApiTransaction>> {
    const isOurs = (tx: ApiTransaction) =>
      tx.outgoing &&
      tx.tokenSymbol.toUpperCase() === row.tokenSymbol.toUpperCase() &&
      (tx.walletId === null || tx.walletId === row.cryptoWallet.walletId) &&
      (tx.idempotencyKey === row.id ||
        (row.providerTransactionId !== null &&
          tx.id === row.providerTransactionId));

    try {
      if (row.providerTransactionId) {
        const tx = parseApiTransaction(
          await this.openXSwitch.getTransaction(row.providerTransactionId),
        );
        if (!tx) return { kind: 'unclear', reason: 'unreadable-transaction' };
        return isOurs(tx)
          ? { kind: 'found', record: tx }
          : { kind: 'foreign', reason: 'transaction-not-ours' };
      }

      const listed: unknown =
        await this.openXSwitch.listOutgoingTransactionsByRef({
          walletId: row.cryptoWallet.walletId,
          refId: row.reference,
        });
      if (!Array.isArray(listed))
        return { kind: 'unclear', reason: 'list-has-no-data-array' };
      if (listed.length === 0) return { kind: 'none' };

      const ours = listed
        .map(parseApiTransaction)
        .filter((tx): tx is ApiTransaction => tx !== null && isOurs(tx));
      if (ours.length === 1) return { kind: 'found', record: ours[0] };
      return {
        kind: 'unclear',
        reason: `${listed.length}-listed-${ours.length}-ours`,
      };
    } catch (error) {
      return {
        kind: 'unclear',
        reason: `lookup-error:${redactForLog(error).replace(/\s+/g, '-')}`,
      };
    }
  }

  /**
   * OpenXSwitch never received it: fail the row and so release the hold. Claim-once under the wallet lock, matching only a
   * row still pending with no provider id, so a webhook that lands first wins. Notifies after the commit.
   */
  private async failUnsentCryptoWithdrawal(row: CryptoRow): Promise<boolean> {
    const { claimed, sale } = await this.prisma.$transaction(async (tx) => {
      await lockCryptoWallet(tx, row.cryptoWalletId);
      const { count } = await tx.cryptoTransaction.updateMany({
        where: {
          id: row.id,
          status: CRYPTO_TX_STATUS.PENDING,
          providerTransactionId: null,
        },
        // As in CryptoService's refusal path: nothing was sent, so the app's idempotency key is released for a retry.
        data: {
          status: CRYPTO_TX_STATUS.FAILED,
          confirmed: false,
          idempotencyKey: null,
        },
      });
      // B26: a sale whose send never reached OpenXSwitch fails with it, in this transaction.
      const sale =
        count === 1 ? await applySaleSendOutcome(tx, row.id, 'failed') : null;
      return { claimed: count === 1, sale };
    });
    if (sale) {
      await notifySaleSendOutcome(
        { notifications: this.notifications, logger: this.logger },
        sale,
      );
    } else if (claimed) {
      await bestEffort(
        this.logger,
        `Crypto withdrawal failure notification for ${row.id}`,
        () =>
          this.notifications.notify({
            kind: 'crypto.withdraw.failed',
            userId: row.userId,
            cryptoTransactionId: row.id,
          }),
      );
    }
    return claimed;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Crypto buys (B70)
  // -------------------------------------------------------------------------------------------------------------------

  /** Re-fetches the order from the buy's own provider and applies it through syncBuy, the webhook's own path. */
  private async reconcileBuyRow(
    row: CryptoTradeTransaction,
    now: Date,
  ): Promise<Verdict> {
    const provider = this.tradeProviders.find(row.provider);
    if (!provider) return this.providerNotRegistered(row);
    const synced = await provider.syncBuy(row, now);
    if (synced.kind === 'unclear') {
      return {
        kind: 'retry',
        action: 'left-unclear',
        detail: `reason=${synced.reason}`,
      };
    }
    const { status, moved, review } = synced.result;
    // Already flagged by the apply (needs_attention, a mismatch, a conflicting final status): the row leaves the scan.
    if (review) return { kind: 'review', reason: review };
    if (isFinalTradeStatus(status)) {
      return {
        kind: 'closed',
        action: !moved ? 'already-closed' : finalBuyAction(status),
        detail: `status=${status}`,
      };
    }
    return { kind: 'retry', action: 'left-open', detail: `status=${status}` };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Crypto sales (B26)
  // -------------------------------------------------------------------------------------------------------------------

  /**
   * Re-fetches the sell order and applies it through syncSale, the webhook's own path. A sale not
   * finished after RECONCILE_MAX_ATTEMPTS looks goes to a person (never silently dropped): the crypto has left.
   */
  private async reconcileSaleRow(
    row: CryptoTradeTransaction,
    now: Date,
  ): Promise<Verdict> {
    const provider = this.tradeProviders.find(row.provider);
    if (!provider) return this.providerNotRegistered(row);
    const synced = await provider.syncSale(row, now);
    if (synced.kind === 'unclear') {
      return {
        kind: 'retry',
        action: 'left-unclear',
        detail: `reason=${synced.reason}`,
      };
    }
    const { state, moved, review } = synced.result;
    // F1: a reopened sale is already with a person; a further reason is logged and it stays in the scan (backoff).
    if (review && row.reviewReason !== SALE_SENT_AFTER_FAILED)
      return { kind: 'review', reason: review };
    if (isFinalSaleState(state)) {
      return {
        kind: 'closed',
        action: !moved ? 'already-closed' : finalSaleAction(state),
        detail: `state=${state}`,
      };
    }
    return { kind: 'retry', action: 'left-open', detail: `state=${state}` };
  }

  /**
   * YC1: an open trade placed with a provider this build cannot ask (a rolled-back release, say). Nobody will settle it
   * automatically, so a person gets it. A reopened sale (F1) is already with a person for a graver reason: it keeps that
   * reason and stays in the scan, logged as an error on every look.
   */
  private providerNotRegistered(row: CryptoTradeTransaction): Verdict {
    this.logger.error(
      `Open trade ${row.reference} (${row.type}) was placed with ${row.provider}, which is not registered in this build`,
    );
    return row.reviewReason === SALE_SENT_AFTER_FAILED
      ? {
          kind: 'retry',
          action: 'error',
          detail: `reason=provider-not-registered provider=${row.provider}`,
        }
      : {
          kind: 'review',
          reason: 'provider-not-registered',
          detail: `provider=${row.provider}`,
        };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Flutterwave charges seen but not final (B73 / B78)
  // -------------------------------------------------------------------------------------------------------------------

  /**
   * Verifies the charge again. Successful: credited (or parked) through creditVerifiedCharge, the webhook's own
   * claim-once path, then the record is closed. Final failure: closed. Anything else: looked at again later.
   */
  private async reconcileChargeRow(row: PendingCharge): Promise<Verdict> {
    const chargeId = row.providerTransactionId;
    let verified: Awaited<ReturnType<FlutterWaveService['verifyTransaction']>>;
    try {
      verified = await this.flutterWave.verifyTransaction(chargeId);
    } catch (error) {
      return {
        kind: 'retry',
        action: 'left-unclear',
        detail: `charge=${chargeId} reason=verify-failed:${redactForLog(error).replace(/\s+/g, '-')}`,
      };
    }
    if (String(verified.id) !== chargeId) {
      return {
        kind: 'retry',
        action: 'left-unclear',
        detail: `charge=${chargeId} reason=a-different-charge-came-back`,
      };
    }

    const outcome = classifyChargeStatus(verified.status);
    switch (outcome) {
      case 'not-final':
        await this.prisma.pendingCharge.updateMany({
          where: { id: row.id, status: PendingChargeStatus.OPEN },
          data: { lastProviderStatus: verified.status },
        });
        return {
          kind: 'retry',
          action: 'left-open',
          detail: `charge=${chargeId} status=${verified.status}`,
        };
      case 'final-no-credit': {
        const closed = await closePendingCharge(
          this.prisma,
          chargeId,
          PendingChargeStatus.FAILED,
          verified.status,
        );
        return {
          kind: 'closed',
          action: closed ? 'failed' : 'already-closed',
          detail: `charge=${chargeId} status=${verified.status}`,
        };
      }
      case 'credit': {
        const result = await creditVerifiedCharge(
          {
            prisma: this.prisma,
            notifications: this.notifications,
            logger: this.logger,
          },
          verified,
          null,
        );
        const closed = await closePendingCharge(
          this.prisma,
          chargeId,
          pendingChargeStatusFor(result),
          verified.status,
        );
        const action =
          result.outcome === 'credited'
            ? 'credited'
            : result.outcome === 'parked'
              ? 'parked'
              : 'already-closed';
        return {
          kind: 'closed',
          action: closed ? action : 'already-closed',
          detail: `charge=${chargeId} outcome=${result.outcome}`,
        };
      }
      default: {
        const unreachable: never = outcome;
        throw new Error(`Unhandled charge outcome ${String(unreachable)}`);
      }
    }
  }
}

function finalBuyAction(
  status: TransactionStatus,
): 'completed' | 'failed' | 'cancelled' {
  switch (status) {
    case TransactionStatus.COMPLETED:
      return 'completed';
    case TransactionStatus.CANCELLED:
      return 'cancelled';
    case TransactionStatus.FAILED:
      return 'failed';
    case TransactionStatus.PENDING:
    case TransactionStatus.PROCESSING:
      throw new Error(`Buy status ${status} is not final`);
    default: {
      const unreachable: never = status;
      throw new Error(`Unhandled buy status ${String(unreachable)}`);
    }
  }
}

/** The run summary's word for a sale that just reached a final state. */
function finalSaleAction(
  state: CryptoSaleState,
): 'completed' | 'failed' | 'refunded' {
  switch (state) {
    case CryptoSaleState.PAID_OUT:
      return 'completed';
    case CryptoSaleState.FAILED:
      return 'failed';
    case CryptoSaleState.REFUNDED:
      return 'refunded';
    case CryptoSaleState.SENDING:
    case CryptoSaleState.CRYPTO_SENT:
    case CryptoSaleState.QUIDAX_RECEIVED:
    case CryptoSaleState.NEEDS_ATTENTION:
      throw new Error(`Sale state ${state} is not final`);
    default: {
      const unreachable: never = state;
      throw new Error(`Unhandled sale state ${String(unreachable)}`);
    }
  }
}
