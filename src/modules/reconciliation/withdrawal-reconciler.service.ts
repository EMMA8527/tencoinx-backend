import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type CryptoTransaction,
  type CryptoWallet,
  type FiatTransaction,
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
import {
  applyWalletEvent,
  type WalletEvent,
} from '../crypto/lib/openxswitch-webhook';
import type { OpenXSwitchLib } from '../crypto/lib/openxswitchlib';
import { PayTxMethod } from '../pay/constants/pay.enums';
import {
  applyVerifiedTransfer,
  closeFiatWithdrawal,
} from '../pay/ledger/fiat-withdrawal';
import {
  parseApiTokenBalances,
  parseApiTransaction,
  type ApiTransaction,
} from './openxswitch-transaction';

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

/** Why a row was taken out of the scan for a person (FiatTransaction/CryptoTransaction.reviewReason). */
export type ReviewReason =
  | 'no-record-not-a-bank-transfer'
  | 'no-record-refund-disabled'
  | 'provider-account-unknown'
  | 'provider-account-changed'
  | 'amount-or-currency-mismatch'
  | 'transfer-id-points-at-another-reference'
  | 'paid-after-refund'
  | 'transaction-not-ours';

/** What one look at one row decided. Only `retry` rows are looked at again, after a backoff. */
type Verdict =
  | {
      kind: 'closed';
      action: 'completed' | 'refunded' | 'failed' | 'already-closed';
      detail?: string;
    }
  | {
      kind: 'retry';
      action: 'left-open' | 'left-unclear' | 'left-young' | 'error';
      detail: string;
      /** The next look is due no later than this (a young "no record" matures then). */
      dueBy?: Date;
    }
  | { kind: 'review'; reason: ReviewReason; detail?: string };

export type ReconcileAction =
  | 'completed'
  | 'refunded'
  | 'failed'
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
      /** Set when the run stopped early because it could no longer hold the run lock. */
      stopped: 'lease-lost' | null;
    };

/** Renews the run lock; false means stop now. */
type KeepAlive = () => Promise<boolean>;

type CryptoRow = CryptoTransaction & { cryptoWallet: CryptoWallet };
type ScanRow = { id: string; nextReconcileAt: Date; reconcileAttempts: number };
type Cursor = { nextReconcileAt: Date; id: string } | null;
type Kind = 'fiat' | 'crypto';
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
 *  - OpenXSwitch success and failed go through applyWalletEvent, the webhook's own path, with a fresh balance. A pending
 *    withdrawal OpenXSwitch has no record of (by our refId) after the same age is marked failed, which only releases the
 *    hold: OpenXSwitch holds the coins and reports the balance, so a wrong call there moves no money, and a later
 *    success event still completes the row.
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
    const stopped = crypto.stopped;
    this.logger.log(
      `reconcile done fiat=${JSON.stringify(fiat.counts)} crypto=${JSON.stringify(crypto.counts)}${stopped ? ` stopped=${stopped}` : ''}`,
    );
    return { fiat: fiat.counts, crypto: crypto.counts, stopped };
  }

  /**
   * Open withdrawals, old enough, not waiting on a person, and due; strictly after the cursor in (nextReconcileAt, id)
   * order. Served by the (type, status, needsReview, nextReconcileAt, id) index.
   */
  private dueWhere(
    now: Date,
    config: ReconcileSettings,
    cursor: Cursor,
  ): Prisma.FiatTransactionWhereInput & Prisma.CryptoTransactionWhereInput {
    return {
      needsReview: false,
      nextReconcileAt: { lte: now },
      createdAt: { lt: new Date(now.getTime() - config.staleAfterMs) },
      ...(cursor && {
        OR: [
          { nextReconcileAt: { gt: cursor.nextReconcileAt } },
          { nextReconcileAt: cursor.nextReconcileAt, id: { gt: cursor.id } },
        ],
      }),
    };
  }

  /** Pages through due rows, applies each verdict, renews the lease after every row. O(rows) provider calls, bounded. */
  private async scan<Row extends ScanRow>(
    kind: Kind,
    now: Date,
    config: ReconcileSettings,
    keepAlive: KeepAlive,
    fetchPage: (cursor: Cursor, take: number) => Promise<Row[]>,
    look: (row: Row) => Promise<Verdict>,
  ): Promise<{ counts: Counts; stopped: 'lease-lost' | null }> {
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
        await this.scheduleNextLook(kind, row.id, nextAt);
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

  private async scheduleNextLook(
    kind: Kind,
    id: string,
    nextReconcileAt: Date,
  ): Promise<void> {
    const where = { id, needsReview: false };
    const data = { reconcileAttempts: { increment: 1 }, nextReconcileAt };
    if (kind === 'fiat')
      await this.prisma.fiatTransaction.updateMany({ where, data });
    else await this.prisma.cryptoTransaction.updateMany({ where, data });
  }

  /** True when this call set the flag (it was not set before). */
  private async flagForReview(
    kind: Kind,
    id: string,
    reviewReason: ReviewReason,
  ): Promise<boolean> {
    const where = { id, needsReview: false };
    const data = { needsReview: true, reviewReason };
    const { count } =
      kind === 'fiat'
        ? await this.prisma.fiatTransaction.updateMany({ where, data })
        : await this.prisma.cryptoTransaction.updateMany({ where, data });
    return count === 1;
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
        const failed = await this.failUnsentCryptoWithdrawal(row);
        return {
          kind: 'closed',
          action: failed ? 'failed' : 'already-closed',
          detail: 'reason=provider-has-no-record',
        };
      }

      case 'found': {
        const tx = view.record;
        if (tx.status === CRYPTO_TX_STATUS.PENDING) {
          return {
            kind: 'retry',
            action: 'left-open',
            detail: 'status=pending',
          };
        }

        const event = await this.walletEventFor(row, tx);
        if (!event) {
          return {
            kind: 'retry',
            action: 'left-unclear',
            detail: 'reason=no-balance-for-token',
          };
        }
        const moved = await applyWalletEvent(
          {
            prisma: this.prisma,
            logger: this.logger,
            notifications: this.notifications,
          },
          row.cryptoWallet,
          event,
        );
        if (!moved) return { kind: 'closed', action: 'already-closed' };
        return {
          kind: 'closed',
          action:
            tx.status === CRYPTO_TX_STATUS.SUCCESS ? 'completed' : 'failed',
          detail: `provider=${tx.id}`,
        };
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
   * The event the webhook would have delivered. A success needs OpenXSwitch's current balance (the webhook carries it, the
   * transaction API does not); without one the row is left for the next run. A failure changes no balance.
   */
  private async walletEventFor(
    row: CryptoRow,
    tx: ApiTransaction,
  ): Promise<WalletEvent | null> {
    let balance: Prisma.Decimal | null = null;
    let occurredAt = new Date();

    if (tx.status === CRYPTO_TX_STATUS.SUCCESS) {
      const blockchain = tx.blockchain ?? row.blockchain;
      const lines = parseApiTokenBalances(
        await this.openXSwitch.getWalletTokenBalances({
          walletId: row.cryptoWallet.walletId,
          token: tx.tokenSymbol,
          blockchain,
        }),
      );
      const line = lines.find(
        (item) =>
          item.symbol.toUpperCase() === tx.tokenSymbol.toUpperCase() &&
          item.blockchain.toUpperCase() === blockchain.toUpperCase(),
      );
      if (!line) return null;
      balance = line.balance;
      // The balance belongs to this moment; saveBalance keeps a newer one already stored.
      occurredAt = line.updatedAt;
    }

    return {
      providerId: tx.id,
      reference: tx.refId ?? row.reference,
      idempotencyKey: tx.idempotencyKey,
      type: TransactionType.WITHDRAW,
      status: tx.status,
      amount: tx.amount,
      totalAmount: tx.totalAmount,
      totalFee: tx.totalFee,
      hash: tx.txHash,
      confirmation: tx.confirmation,
      confirmedAt: tx.confirmedAt,
      occurredAt,
      providerWalletId: row.cryptoWallet.walletId,
      token: {
        name: tx.tokenName ?? tx.tokenSymbol,
        symbol: tx.tokenSymbol,
        blockchain: tx.blockchain ?? row.blockchain,
        contractAddress: tx.tokenAddress,
        isNative: tx.isNative,
        decimals: tx.decimals,
        balance,
      },
      params: tx.raw,
    };
  }

  /**
   * OpenXSwitch never received it: fail the row and so release the hold. Claim-once under the wallet lock, matching only a
   * row still pending with no provider id, so a webhook that lands first wins. Notifies after the commit.
   */
  private async failUnsentCryptoWithdrawal(row: CryptoRow): Promise<boolean> {
    const claimed = await this.prisma.$transaction(async (tx) => {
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
      return count === 1;
    });
    if (claimed) {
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
}
