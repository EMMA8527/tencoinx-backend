import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  MissingDepositStatus,
  type MissingWalletDeposit,
  Prisma,
  TransactionType,
  type WalletDepositScan,
} from '@prisma/client';
import type Redis from 'ioredis';
import {
  reconcileConfig,
  walletDepositCheckConfig,
} from '../../config/env.config';
import { PrismaService } from '../../prisma/prisma.service';
import { CryptoBalanceRefreshProducer } from '../../queue/crypto-balance.producer';
import { acquireLease } from '../../redis/redis-lock';
import { REDIS_CLIENT } from '../../redis/redis.constants';
import { NotificationService } from '../../services/notification/notification.service';
import { redactForLog } from '../../utils/text.util';
import { CRYPTO_TX_STATUS } from '../crypto/lib/crypto-wallet-lock';
import {
  settleWalletTransaction,
  type WalletDelivery,
} from '../crypto/lib/wallet-events';
import type {
  IncomingPage,
  WalletProvider,
  WalletTransaction,
} from '../crypto/wallets/wallet-provider';
import { WalletProviders } from '../crypto/wallets/wallet-providers.service';
import {
  CLOSED_WITHOUT_ID,
  CREDITED_AFTER_CLOSING,
  placeholderId,
} from './missing-deposit';
import { reconcileBackoffMs } from './withdrawal-reconciler.service';

const RUN_LOCK_KEY = 'wallet-deposits:check:lock';
/** Renewed before every page and every deposit; each of those waits on at most a few provider calls of 30 s. */
const RUN_LOCK_TTL_MS = 10 * 60 * 1000;
const MINUTE_MS = 60_000;
/**
 * A reading that has got no further for this long starts again from the first page, in case its cursor no longer works.
 * Never by its age: one that needs many runs would then start over for ever, and not reach its end.
 */
const PASS_STUCK_MS = 24 * 60 * MINUTE_MS;
/** Deposits looked at per company and run. The rest are due in the next one, oldest first. */
const MAX_LOOKS_PER_RUN = 200;
const MAX_RESULT_LENGTH = 300;

/** What one run did at one company. */
export type DepositCheckSummary = {
  pages: number;
  /** The list was read to its end: the watermark moved. */
  complete: boolean;
  /** Deposits found unsettled that were not known to be. */
  found: number;
  unreadable: number;
  /** Settled by this check. */
  credited: number;
  /** Handed to a person in this run. */
  toAPerson: number;
  /** Why the list was not read to its end; null when it was, or when the page cap ended the run. */
  listError: string | null;
};

export type DepositCheckResult =
  | { ran: false; reason: 'off' | 'busy' }
  | { ran: true; companies: Record<string, DepositCheckSummary> };

type KeepAlive = () => Promise<boolean>;
type Pass = { startedAt: Date; since: Date; cursor: string | null };

/** What a look decided. `credited.moved`: this look credited it, so its webhook had not. */
type Verdict =
  | { kind: 'credited'; moved: boolean; confirmedAt: Date | null }
  | {
      kind: 'closed';
      status: Extract<MissingDepositStatus, 'FAILED' | 'PARKED' | 'NOT_OURS'>;
      result: string;
    }
  /** It will not fix itself. */
  | { kind: 'review'; result: string }
  | { kind: 'retry'; result: string };

/** Pure. A deposit is only ever closed on a final answer; everything else is looked at again. */
export function verdictOf(delivery: WalletDelivery): Verdict {
  switch (delivery.kind) {
    case 'recorded':
      if (delivery.type !== TransactionType.DEPOSIT) {
        return { kind: 'review', result: 'listed-incoming-but-is-outgoing' };
      }
      if (delivery.status === CRYPTO_TX_STATUS.SUCCESS) {
        const { moved, confirmedAt } = delivery;
        return { kind: 'credited', moved, confirmedAt };
      }
      return delivery.status === CRYPTO_TX_STATUS.FAILED
        ? { kind: 'closed', status: 'FAILED', result: 'failed' }
        : { kind: 'retry', result: 'still-pending' };
    case 'for-a-person':
      // Only a successful deposit was put in unmatched_deposits; any other must still reach its end.
      return delivery.status === CRYPTO_TX_STATUS.SUCCESS
        ? { kind: 'closed', status: 'PARKED', result: 'in-unmatched-deposits' }
        : { kind: 'retry', result: `cannot-be-matched-${delivery.status}` };
    case 'unknown-status':
      return {
        kind: 'retry',
        result: `unknown-status-${delivery.rawStatus ?? 'none'}`,
      };
    case 'not-ours':
      return { kind: 'closed', status: 'NOT_OURS', result: 'not-ours' };
    default: {
      const unreachable: never = delivery;
      throw new Error(`Unhandled delivery ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * Finds crypto deposits whose webhook never came (B302), by reading each wallet company's own list of them.
 *
 * Two steps, so that one bad deposit can never hold back another:
 * 1. Read the list (WalletProvider.listIncoming). Every deposit to a customer's wallet that is not settled here gets a row
 *    in missing_wallet_deposits, in the same transaction that saves the place reached in the list.
 * 2. Look at the rows that are due. Each goes through settleWalletTransaction, the webhook's own path: fetched, matched and
 *    applied by id, under the same locks, so a webhook arriving at the same moment credits it once between them. Nothing is
 *    ever credited from the list, or from our row.
 *
 * The invariant: every deposit in the company's list at `checked_through` (and not dated before the first reading's start)
 * is settled, or has a row that stays open until it is. One that enters the list later is found by the next reading, if it
 * is dated no more than WALLET_DEPOSIT_CHECK_OVERLAP_HOURS before it entered. It holds because `checked_through` moves
 * only when a reading has reached its end, and then only to the moment that reading began; because each reading goes back
 * the overlap before it; and because a deposit listed as pending gets a row too, so the success that follows it is not
 * missed. What it cannot find is a deposit the company lists later than the overlap, or never.
 *
 * A reading that fails or meets the page cap moves nothing: the next run goes on from the page it reached, and deposits
 * that arrive meanwhile can only push others further down the list, where they are still to be read. (One that has
 * got no further for a day starts again from the top, in case the place it kept is no good.)
 *
 * A row that cannot be finished goes to a person after RECONCILE_MAX_ATTEMPTS looks (about 40 hours), and is still looked at
 * every RECONCILE_BACKOFF_MAX_HOURS, so it closes itself if that comes to work.
 *
 * A deposit is first looked at RECONCILE_STALE_MINUTES after it was made, to leave its webhook time. One this check had to
 * credit is logged as an error, with how late it was: more than the odd one means the webhooks are broken.
 *
 * Work per run and company: WALLET_DEPOSIT_CHECK_MAX_PAGES pages (three indexed queries each) and 200 deposits.
 */
@Injectable()
export class WalletDepositCheckService {
  private readonly logger = new Logger(WalletDepositCheckService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly walletProviders: WalletProviders,
    private readonly balanceRefresh: CryptoBalanceRefreshProducer,
  ) {}

  async runOnce(now = new Date()): Promise<DepositCheckResult> {
    if (!walletDepositCheckConfig().enabled) {
      return { ran: false, reason: 'off' };
    }
    const lease = await acquireLease(this.redis, RUN_LOCK_KEY, RUN_LOCK_TTL_MS);
    if (!lease) return { ran: false, reason: 'busy' };
    const keepAlive: KeepAlive = () =>
      lease.extend(RUN_LOCK_TTL_MS).catch((error: unknown) => {
        this.logger.error(
          `Deposit check lock renewal failed, stopping the run: ${redactForLog(error)}`,
        );
        return false;
      });
    try {
      const companies: Record<string, DepositCheckSummary> = {};
      for (const provider of this.walletProviders.all()) {
        const summary = await this.checkCompany(provider, now, keepAlive);
        if (summary) companies[provider.id] = summary;
      }
      return { ran: true, companies };
    } finally {
      await lease.release().catch((error: unknown) => {
        this.logger.warn(
          `Deposit check lock release failed (it expires on its own): ${redactForLog(error)}`,
        );
      });
    }
  }

  /** One company's run; null when no customer has a wallet there. Public so a test can run two at once without the lock. */
  async checkCompany(
    provider: WalletProvider,
    now: Date,
    keepAlive: KeepAlive = () => Promise.resolve(true),
  ): Promise<DepositCheckSummary | null> {
    const firstWallet = await this.prisma.cryptoWallet.findFirst({
      where: { provider: provider.id },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    if (!firstWallet) return null;

    const summary: DepositCheckSummary = {
      pages: 0,
      complete: false,
      found: 0,
      unreadable: 0,
      credited: 0,
      toAPerson: 0,
      listError: null,
    };
    try {
      await this.readList(
        provider,
        firstWallet.createdAt,
        now,
        keepAlive,
        summary,
      );
    } catch (error) {
      summary.listError = redactForLog(error);
      this.logger.error(
        `[${provider.name} deposits] the list could not be read, so deposits whose webhook never came are not being found: ${summary.listError}`,
      );
    }
    await this.lookAtDue(provider, now, keepAlive, summary);
    await this.reportAfterClosing(provider);
    return summary;
  }

  /**
   * B328: staff closed a deposit the company listed without an id. If it gets one later it is credited like any other, once,
   * whether its webhook or this check brings it: right, since closing paid nothing out, but not to pass unseen. No record ties
   * the two together, so this looks for a deposit made before the closing and credited after it, and says so once for each
   * closed item. One query, over the few rows in that state.
   */
  private async reportAfterClosing({
    id: provider,
    name,
  }: WalletProvider): Promise<void> {
    const found = await this.prisma.$queryRaw<
      { id: string; transactionId: string }[]
    >`
      UPDATE missing_wallet_deposits m SET last_result = ${CREDITED_AFTER_CLOSING}, updated_at = now()
      FROM (
        SELECT DISTINCT ON (closed.id) closed.id, t.id AS transaction_id
        FROM missing_wallet_deposits closed JOIN crypto_transactions t ON t.provider = closed.provider
          AND t.type = 'DEPOSIT' AND t.status = ${CRYPTO_TX_STATUS.SUCCESS}
          AND t.created_at > closed.closed_at AND t.confirmed_at < closed.closed_at
        WHERE closed.status = 'CLOSED_BY_STAFF' AND closed.provider = ${provider}::"WalletProviderId"
          AND closed.last_result = ${CLOSED_WITHOUT_ID}
        ORDER BY closed.id, t.created_at) late
      WHERE m.id = late.id RETURNING m.id, late.transaction_id AS "transactionId"`;
    for (const { id, transactionId } of found) {
      this.logger.error(
        `[${name} deposits] staff closed a deposit without an id (missing deposit=${id}), and one from before that was credited afterwards (crypto transaction=${transactionId}): it may be the same`,
      );
    }
  }

  /** Step 1. Throws when a page cannot be had; what was read before it is saved. */
  private async readList(
    provider: WalletProvider,
    firstWalletAt: Date,
    now: Date,
    keepAlive: KeepAlive,
    summary: DepositCheckSummary,
  ): Promise<void> {
    const { maxPagesPerRun } = walletDepositCheckConfig();
    const accountRef = await provider.accountRef();
    const scan = await this.scanOf(provider, accountRef, firstWalletAt);
    let pass = await this.passOf(scan, now);

    while (summary.pages < maxPagesPerRun) {
      if (!(await keepAlive())) return;
      const page = await provider.listIncoming(pass);
      // The page may be another account's list: it says nothing about this one's.
      if ((await provider.accountRef()) !== accountRef) {
        throw new Error('the keys changed while the list was read');
      }
      await this.savePage(provider, scan, pass, page, now, summary);
      summary.pages += 1;
      if (page.next === null) {
        summary.complete = true;
        return;
      }
      pass = { ...pass, cursor: page.next };
    }
    this.logger.warn(
      `[${provider.name} deposits] ${summary.pages} pages read and the list goes on; the next run continues. Read to its end so far: up to ${scan.checkedThrough.toISOString()}`,
    );
  }

  /** How far this account's list has been read; the first time, where to start. */
  private async scanOf(
    provider: WalletProvider,
    accountRef: string,
    firstWalletAt: Date,
  ): Promise<WalletDepositScan> {
    const key = { provider: provider.id, accountRef };
    const known = await this.prisma.walletDepositScan.findUnique({
      where: { provider_accountRef: key },
    });
    if (known) return known;

    const { startAt } = walletDepositCheckConfig();
    if (startAt === 'invalid') {
      this.logger.error(
        'WALLET_DEPOSIT_CHECK_START is not a date in the past and is not used',
      );
    }
    const start =
      startAt === null || startAt === 'invalid' ? firstWalletAt : startAt;
    this.logger.warn(
      `[${provider.name} deposits] first reading of this account, from ${start.toISOString()}` +
        (start > firstWalletAt
          ? `; our first wallet there is from ${firstWalletAt.toISOString()}, and what came in between is NOT looked for`
          : ''),
    );
    return this.prisma.walletDepositScan.create({
      data: { ...key, checkedThrough: start },
    });
  }

  /** The reading under way, or a new one. */
  private async passOf(scan: WalletDepositScan, now: Date): Promise<Pass> {
    const {
      provider,
      accountRef,
      passStartedAt,
      passSince,
      passCursor,
      passMovedAt,
    } = scan;
    if (
      passStartedAt &&
      passSince &&
      passMovedAt &&
      now.getTime() - passMovedAt.getTime() < PASS_STUCK_MS
    ) {
      return { startedAt: passStartedAt, since: passSince, cursor: passCursor };
    }
    const { overlapMs } = walletDepositCheckConfig();
    const pass: Pass = {
      startedAt: now,
      since: new Date(scan.checkedThrough.getTime() - overlapMs),
      cursor: null,
    };
    await this.prisma.walletDepositScan.update({
      where: { provider_accountRef: { provider, accountRef } },
      data: {
        passStartedAt: pass.startedAt,
        passSince: pass.since,
        passCursor: null,
        passMovedAt: now,
      },
    });
    return pass;
  }

  /**
   * Saves what a page holds that is not settled here, and the place reached, in one transaction. The place moves only from
   * where this run read it: a run that lost its lock to another one throws here and saves nothing.
   */
  private async savePage(
    provider: WalletProvider,
    scan: WalletDepositScan,
    pass: Pass,
    page: IncomingPage,
    now: Date,
    summary: DepositCheckSummary,
  ): Promise<void> {
    const { staleAfterMs } = reconcileConfig();
    const missing = await this.unsettled(provider, page.transactions);
    const common = { provider: provider.id, accountRef: scan.accountRef };
    const rows: Prisma.MissingWalletDepositCreateManyInput[] = [
      ...missing.map((tx) => ({
        ...common,
        providerTransactionId: tx.id,
        listedAt: tx.createdAt,
        lastResult: `listed-${tx.status}`,
        nextLookAt: new Date(
          Math.max(
            now.getTime(),
            (tx.confirmedAt ?? tx.createdAt ?? now).getTime() + staleAfterMs,
          ),
        ),
      })),
      ...page.unreadable.map(({ id, fingerprint }) =>
        id !== null
          ? {
              ...common,
              providerTransactionId: id,
              lastResult: 'listed-unreadable',
              nextLookAt: now,
            }
          : {
              ...common,
              providerTransactionId: placeholderId(fingerprint),
              status: MissingDepositStatus.NEEDS_REVIEW,
              lastResult: 'listed-unreadable-without-an-id',
            },
      ),
    ];
    const succeeded = missing
      .filter((tx) => tx.status === CRYPTO_TX_STATUS.SUCCESS)
      .map((tx) => tx.id);

    const added = await this.prisma.$transaction(async (db) => {
      const { count } = await db.walletDepositScan.updateMany({
        where: {
          ...common,
          passStartedAt: pass.startedAt,
          passCursor: pass.cursor,
        },
        data:
          page.next === null
            ? {
                checkedThrough: pass.startedAt,
                lastCompletedAt: now,
                passStartedAt: null,
                passSince: null,
                passCursor: null,
                passMovedAt: null,
              }
            : { passCursor: page.next, passMovedAt: now },
      });
      if (count !== 1) throw new Error('another run is reading this list');
      await db.missingWalletDeposit.updateMany({
        where: {
          provider: provider.id,
          providerTransactionId: { in: succeeded },
          status: MissingDepositStatus.FAILED,
        },
        data: {
          status: MissingDepositStatus.OPEN,
          lastResult: 'listed-success-after-failed',
          attempts: 0,
          nextLookAt: now,
          closedAt: null,
        },
      });
      return db.missingWalletDeposit.createManyAndReturn({
        data: rows,
        skipDuplicates: true,
      });
    });

    const isUnreadable = (row: MissingWalletDeposit) =>
      row.lastResult.startsWith('listed-unreadable');
    const unreadable = added.filter(isUnreadable);
    summary.found += added.length - unreadable.length;
    summary.unreadable += unreadable.length;
    for (const row of unreadable) {
      const forAPerson = row.status === MissingDepositStatus.NEEDS_REVIEW;
      if (forAPerson) summary.toAPerson += 1;
      this.logger.error(
        `[${provider.name} deposits] a listed deposit cannot be read (${row.providerTransactionId}): missing deposit=${row.id}, ${forAPerson ? 'it has no id to fetch it by and needs a person' : 'it will be fetched by its id'}`,
      );
    }
  }

  /**
   * The listed deposits that go to a customer's wallet (or do not say where) and are not on record here as far as the
   * company has them. One still pending counts, recorded or not: the success that follows may never be announced.
   */
  private async unsettled(
    provider: WalletProvider,
    listed: readonly WalletTransaction[],
  ): Promise<WalletTransaction[]> {
    if (listed.length === 0) return [];
    const walletIds = listed.flatMap(({ walletId }) => walletId ?? []);
    const [wallets, recorded] = await Promise.all([
      this.prisma.cryptoWallet.findMany({
        where: { provider: provider.id, walletId: { in: walletIds } },
        select: { walletId: true },
      }),
      this.prisma.cryptoTransaction.findMany({
        where: {
          provider: provider.id,
          providerTransactionId: { in: listed.map(({ id }) => id) },
        },
        select: { providerTransactionId: true, status: true },
      }),
    ]);
    const ours = new Set(wallets.map(({ walletId }) => walletId));
    const statuses = new Map(
      recorded.map((row) => [row.providerTransactionId, row.status]),
    );
    return listed.filter(({ id, walletId, status }) => {
      if (walletId !== null && !ours.has(walletId)) return false;
      const known = statuses.get(id);
      return !(
        known === CRYPTO_TX_STATUS.SUCCESS ||
        (known === CRYPTO_TX_STATUS.FAILED && status === known)
      );
    });
  }

  /** Step 2. Never throws for one deposit: it is put off, and the next one is looked at. */
  private async lookAtDue(
    provider: WalletProvider,
    now: Date,
    keepAlive: KeepAlive,
    summary: DepositCheckSummary,
  ): Promise<void> {
    const due = await this.prisma.missingWalletDeposit.findMany({
      where: { provider: provider.id, nextLookAt: { lte: now } },
      orderBy: [{ nextLookAt: 'asc' }, { id: 'asc' }],
      take: MAX_LOOKS_PER_RUN,
    });
    for (const row of due) {
      if (!(await keepAlive())) return;
      const verdict = await this.look(provider, row).catch(
        (error: unknown): Verdict => ({
          kind: 'retry',
          result: redactForLog(error).slice(0, MAX_RESULT_LENGTH),
        }),
      );
      await this.conclude(provider, row, verdict, now, summary);
    }
  }

  private async look(
    provider: WalletProvider,
    { providerTransactionId }: MissingWalletDeposit,
  ): Promise<Verdict> {
    const settled = await this.prisma.cryptoTransaction.findFirst({
      where: {
        provider: provider.id,
        providerTransactionId,
        status: CRYPTO_TX_STATUS.SUCCESS,
      },
      select: { id: true },
    });
    if (settled) return { kind: 'credited', moved: false, confirmedAt: null };
    return verdictOf(
      await settleWalletTransaction(
        {
          prisma: this.prisma,
          logger: this.logger,
          notifications: this.notifications,
          provider,
          balanceRefresh: this.balanceRefresh,
        },
        providerTransactionId,
      ),
    );
  }

  private async conclude(
    provider: WalletProvider,
    row: MissingWalletDeposit,
    verdict: Verdict,
    now: Date,
    summary: DepositCheckSummary,
  ): Promise<void> {
    const what = `[${provider.name} deposits] deposit ${row.providerTransactionId}`;
    switch (verdict.kind) {
      case 'credited':
        await this.close(
          row,
          MissingDepositStatus.CREDITED,
          verdict.moved ? 'credited-by-the-check' : 'already-credited',
          now,
        );
        if (verdict.moved) {
          summary.credited += 1;
          this.reportLate(
            what,
            verdict.confirmedAt ?? row.listedAt ?? row.createdAt,
          );
        }
        return;
      case 'closed':
        await this.close(row, verdict.status, verdict.result, now);
        if (verdict.status === MissingDepositStatus.PARKED) {
          summary.toAPerson += 1;
        }
        return;
      case 'review':
      case 'retry':
        return this.putOff(what, row, verdict, now, summary);
      default: {
        const unreachable: never = verdict;
        throw new Error(`Unhandled verdict ${JSON.stringify(unreachable)}`);
      }
    }
  }

  private async close(
    { id }: MissingWalletDeposit,
    status: MissingDepositStatus,
    lastResult: string,
    now: Date,
  ): Promise<void> {
    await this.prisma.missingWalletDeposit.updateMany({
      where: { id, closedAt: null },
      data: {
        status,
        lastResult,
        attempts: { increment: 1 },
        nextLookAt: null,
        closedAt: now,
      },
    });
  }

  private async putOff(
    what: string,
    row: MissingWalletDeposit,
    verdict: Extract<Verdict, { kind: 'review' | 'retry' }>,
    now: Date,
    summary: DepositCheckSummary,
  ): Promise<void> {
    const { backoffBaseMs, backoffMaxMs, maxAttempts } = reconcileConfig();
    const attempts = row.attempts + 1;
    const toAPerson =
      row.status === MissingDepositStatus.OPEN &&
      (verdict.kind === 'review' || attempts >= maxAttempts);
    const waits =
      toAPerson || row.status === MissingDepositStatus.NEEDS_REVIEW
        ? backoffMaxMs
        : reconcileBackoffMs(attempts, backoffBaseMs, backoffMaxMs);
    const { count } = await this.prisma.missingWalletDeposit.updateMany({
      // Only the row this look began with. If staff asked for another look meanwhile (AdminReviewsService.lookAgain), theirs
      // stands: it is due now, with its attempts back at 0.
      where: {
        id: row.id,
        closedAt: null,
        status: row.status,
        attempts: row.attempts,
      },
      data: {
        ...(toAPerson ? { status: MissingDepositStatus.NEEDS_REVIEW } : {}),
        lastResult: verdict.result,
        attempts,
        nextLookAt: new Date(now.getTime() + waits),
      },
    });
    if (toAPerson && count === 1) {
      summary.toAPerson += 1;
      this.logger.error(
        `${what} needs a person: not settled after ${attempts} look(s), last ${verdict.result} (missing deposit=${row.id})`,
      );
    }
  }

  private reportLate(what: string, happenedAt: Date): void {
    const lateMs = Date.now() - happenedAt.getTime();
    const minutes = Math.max(0, Math.round(lateMs / MINUTE_MS));
    if (lateMs < reconcileConfig().staleAfterMs) {
      this.logger.log(`${what} credited ${minutes} min after it was made`);
      return;
    }
    this.logger.error(
      `${what} was credited ${minutes} min late, by this check: its webhook never came, or was refused. More than the odd one means the webhooks are broken`,
    );
  }
}
