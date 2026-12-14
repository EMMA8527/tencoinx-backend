import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MissingDepositStatus,
  PendingChargeStatus,
  Prisma,
} from '@prisma/client';
import { walletDepositCheckConfig } from '../../../config/env.config';
import { PrismaService } from '../../../prisma/prisma.service';
import { decimalString } from '../../../utils/decimal.util';
import type { SignedInContext } from '../access/admin-access';
import { holds } from '../access/permissions';
import { hasProviderId } from '../../reconciliation/missing-deposit';
import { AdminAudit } from '../audit/admin-audit.service';
import { AdminProposals } from '../proposals/admin-proposals.service';
import { conflict } from '../shared/admin-errors';
import { holdActor } from '../shared/admin-locks';
import {
  afterCursorOldestFirst,
  type Cursor,
  cursorTime,
  decodeCursor,
  mergeOldestFirst,
  pageOf,
} from '../shared/cursor';
import { allOf } from '../shared/list.dto';
import { maskEmail, maskFreeText } from '../shared/mask';
import {
  CRYPTO_ROW,
  cryptoRow,
  cryptoStatus,
  FIAT_ROW,
  fiatRow,
  providerName,
  TRADE_ROW,
  type TransactionRow,
  tradeRow,
} from '../transactions/transaction-rows';
import type {
  AdminReviewsQueryDto,
  ProposeForReviewDto,
} from './admin-reviews.dto';
import { CLOSABLE_SOURCES } from './review-proposals';
import {
  chargeMayBeLookedAtAgain,
  depositMayBeClosed,
  depositMayBeCredited,
  fiatMayBeClosed,
  fiatMayBeLookedAtAgain,
  fiatMayBeRecovered,
  fiatMayBeReturned,
  MISSING_DEPOSIT_REASON,
  missingDepositMayBeClosed,
  missingDepositMayBeLookedAtAgain,
  REVIEW_SOURCES,
  type ReviewAction,
  type ReviewProposal,
  type ReviewSource,
} from './review-rules';

const TIME = Prisma.sql`t.created_at`;
const TABLES: Record<ReviewSource, Prisma.Sql> = {
  FIAT: Prisma.sql`fiat_transactions t WHERE t.needs_review`,
  CRYPTO: Prisma.sql`crypto_transactions t WHERE t.needs_review`,
  TRADE: Prisma.sql`crypto_trade_transactions t WHERE t.needs_review`,
  UNMATCHED_DEPOSIT: Prisma.sql`unmatched_deposits t WHERE t.status = 'NEEDS_REVIEW'`,
  CHARGE: Prisma.sql`pending_charges t WHERE t.status = 'NEEDS_REVIEW'`,
  MISSING_DEPOSIT: Prisma.sql`missing_wallet_deposits t WHERE t.status = 'NEEDS_REVIEW'`,
};
const CUSTOMER = {
  select: { id: true, fullName: true, username: true },
} as const;
const NO_REASON = 'unknown';
const NO_ID = 'No id';

type Item = { readonly source: ReviewSource; readonly id: string };
type Found = Cursor & Item;
type ReviewRow = {
  id: string;
  source: ReviewSource;
  reason: string;
  amount: string | null;
  currency: string | null;
  customer: { id: string; fullName: string; username: string | null } | null;
  provider: string;
  reference: string;
  waitingSince: string;
  openProposalId: string | null;
};
type Fact = { label: string; ours: string | null; theirs: string | null };
type Detail = {
  facts: Fact[];
  transaction: { kind: 'FIAT' | 'CRYPTO' | 'TRADE'; id: string } | null;
  possible: ReviewAction[];
};

/** Everything the system set aside for a person, from six tables as one queue. */
@Injectable()
export class AdminReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly proposals: AdminProposals,
    private readonly audit: AdminAudit,
  ) {}

  /**
   * Oldest first, under one cursor: each table gives its own next `limit + 1` rows and the first of them all together are the
   * page, so none is skipped or repeated. O(sources * limit) rows read, from indexes that begin with the flag or the status.
   */
  async list(query: AdminReviewsQueryDto) {
    const { limit } = query;
    const cursor = decodeCursor(query.cursor);
    const sources: readonly ReviewSource[] = query.source
      ? [query.source]
      : REVIEW_SOURCES;
    const lists = await Promise.all(
      sources.map(async (source): Promise<Found[]> => {
        const filters = filtersFor(source, query);
        if (filters === null) return [];
        const rows = await this.prisma.$queryRaw<Cursor[]>`
          SELECT t.id, ${cursorTime(TIME)} AS at FROM ${TABLES[source]}
            AND ${allOf([afterCursorOldestFirst(cursor, TIME, Prisma.sql`t.id`), ...filters])}
          ORDER BY t.created_at, t.id LIMIT ${limit + 1}`;
        return rows.map((row) => ({ ...row, source }));
      }),
    );
    const { rows, nextCursor } = pageOf(
      mergeOldestFirst(lists, limit + 1),
      limit,
    );
    return { data: await this.load(rows), nextCursor };
  }

  /** Every source, the empty ones too. */
  async summary(): Promise<
    { source: ReviewSource; count: number; oldestAt: string | null }[]
  > {
    const rows = await this.prisma.$queryRaw<
      { source: ReviewSource; count: number; oldestAt: Date | null }[]
    >`${Prisma.join(
      REVIEW_SOURCES.map(
        (source) =>
          Prisma.sql`SELECT ${source}::text AS source, count(*)::int AS count, min(t.created_at) AS "oldestAt" FROM ${TABLES[source]}`,
      ),
      ' UNION ALL ',
    )}`;
    const bySource = new Map(rows.map((row) => [row.source, row]));
    return REVIEW_SOURCES.map((source) => ({
      source,
      count: bySource.get(source)?.count ?? 0,
      oldestAt: bySource.get(source)?.oldestAt?.toISOString() ?? null,
    }));
  }

  async get({ actor }: SignedInContext, item: Item) {
    const [row] = await this.load([item]);
    if (!row) throw new NotFoundException('This item is not in the queue');
    const { possible, ...detail } = await this.detail(item);
    const open = (await this.proposals.openFor([item.id])).get(item.id);
    const isProposed = (action: ReviewAction) =>
      action !== 'LOOK_AGAIN' && open?.kinds.includes(action) === true;
    return {
      ...row,
      ...detail,
      actions: holds(actor.permissions, 'reviews:manage')
        ? possible.filter((action) => !isProposed(action))
        : [],
    };
  }

  /**
   * Hands an item back to the reconciler, which asks the provider on its next run and settles the item by its own rules or
   * sets it aside again. Only an item the reconciler then scans: each write carries the state its scan looks for, and
   * changes exactly one row or nothing. Moves no money.
   */
  async lookAgain(
    context: SignedInContext,
    { source, id }: Item,
    reason: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await holdActor(tx, context.actor, 'reviews:manage');
      await this.proposals.endOpenFor(tx, context, source, id);
      const before = await handBack(tx, source, id);
      await this.audit.record(tx, context, {
        action: 'review.looked_again',
        resource: 'review',
        resourceId: id,
        description: `Sent an item back to be checked automatically (${ITEM[source]})`,
        reason,
        changes: [{ field: 'review', before, after: null }],
      });
    });
  }

  async propose(
    context: SignedInContext,
    item: Item,
    { action, customerId, refundReference, reason }: ProposeForReviewDto,
  ) {
    if (!(await this.load([item])).length) {
      throw new NotFoundException('This item is not in the queue');
    }
    if (customerId !== undefined && action !== 'CREDIT_DEPOSIT') {
      throw new BadRequestException([
        'customerId is only for crediting a deposit',
      ]);
    }
    // What is possible here at all. Whether the provider and the row's state allow it is the handler's to say.
    if (!SOURCES_OF[action].includes(item.source)) {
      throw conflict('This cannot be done with this item.');
    }
    const wasSentBack =
      action === 'CLOSE' && item.source === 'UNMATCHED_DEPOSIT';
    if (wasSentBack !== (refundReference !== undefined)) {
      throw new BadRequestException([
        wasSentBack
          ? 'refundReference is needed: the reference of the refund that sent the money back'
          : 'refundReference is only for closing a deposit that was sent back',
      ]);
    }
    return this.proposals.propose(
      context,
      action,
      inputFor(action, item, { customerId, refundReference }),
      reason,
    );
  }

  // ---------------------------------------------------------------------------------------------------------------------

  /** The rows in full, in the order given; one that has left the queue is left out. One query per source, one for proposals. */
  private async load(found: readonly Item[]): Promise<ReviewRow[]> {
    const ids = (source: ReviewSource) => ({
      in: found.filter((item) => item.source === source).map(({ id }) => id),
    });
    const [fiat, crypto, trades, deposits, charges, missing, open] =
      await Promise.all([
        this.prisma.fiatTransaction.findMany({
          where: { id: ids('FIAT'), needsReview: true },
          include: FIAT_ROW,
        }),
        this.prisma.cryptoTransaction.findMany({
          where: { id: ids('CRYPTO'), needsReview: true },
          include: CRYPTO_ROW,
        }),
        this.prisma.cryptoTradeTransaction.findMany({
          where: { id: ids('TRADE'), needsReview: true },
          include: TRADE_ROW,
        }),
        this.prisma.unmatchedDeposit.findMany({
          where: { id: ids('UNMATCHED_DEPOSIT'), status: 'NEEDS_REVIEW' },
          include: { user: CUSTOMER },
        }),
        this.prisma.pendingCharge.findMany({
          where: {
            id: ids('CHARGE'),
            status: PendingChargeStatus.NEEDS_REVIEW,
          },
        }),
        this.prisma.missingWalletDeposit.findMany({
          where: {
            id: ids('MISSING_DEPOSIT'),
            status: MissingDepositStatus.NEEDS_REVIEW,
          },
        }),
        this.proposals.openFor(found.map(({ id }) => id)),
      ]);
    const rows: Omit<ReviewRow, 'openProposalId'>[] = [
      ...fiat.map((row) => fromTransaction('FIAT', fiatRow(row), row)),
      ...crypto.map((row) => fromTransaction('CRYPTO', cryptoRow(row), row)),
      ...trades.map((row) => fromTransaction('TRADE', tradeRow(row), row)),
      ...deposits.map((row) => ({
        id: row.id,
        source: 'UNMATCHED_DEPOSIT' as const,
        reason: row.reason,
        amount: decimalString(row.amount),
        currency: row.currency,
        customer: row.user,
        provider: providerName(row.provider),
        reference: row.providerReference,
        waitingSince: row.createdAt.toISOString(),
      })),
      ...charges.map((row) => ({
        id: row.id,
        source: 'CHARGE' as const,
        reason: row.reviewReason ?? NO_REASON,
        amount: null,
        currency: null,
        customer: null,
        provider: providerName(row.provider),
        reference: row.providerTransactionId,
        waitingSince: row.createdAt.toISOString(),
      })),
      ...missing.map((row) => ({
        id: row.id,
        source: 'MISSING_DEPOSIT' as const,
        reason: MISSING_DEPOSIT_REASON,
        amount: null,
        currency: null,
        customer: null,
        provider: providerName(row.provider),
        reference: hasProviderId(row) ? row.providerTransactionId : NO_ID,
        waitingSince: row.createdAt.toISOString(),
      })),
    ];
    const byId = new Map(
      rows.map((row) => [
        row.id,
        { ...row, openProposalId: open.get(row.id)?.id ?? null },
      ]),
    );
    return found.flatMap(({ id }) => byId.get(id) ?? []);
  }

  /** What we hold beside what the provider last told us. Reads our tables only: opening an item asks no provider. */
  private async detail({ source, id }: Item): Promise<Detail> {
    switch (source) {
      case 'FIAT': {
        const row = await this.prisma.fiatTransaction.findUniqueOrThrow({
          where: { id },
        });
        return {
          facts: [
            fact('Amount', money(row.amount, row.currency)),
            fact('Taken from the wallet', money(row.totalAmount, row.currency)),
            fact('Status', row.status),
            ...(fiatMayBeRecovered(row)
              ? [
                  fact(
                    'Taken back so far',
                    money(row.recoveredAmount, row.currency),
                  ),
                  fact(
                    'Still owed',
                    money(
                      row.totalAmount.minus(row.recoveredAmount),
                      row.currency,
                    ),
                  ),
                ]
              : []),
            fact('Provider transfer', null, row.providerTransactionId),
            fact('Automatic checks so far', String(row.reconcileAttempts)),
          ],
          transaction: { kind: 'FIAT', id },
          possible: [
            ...allowed('LOOK_AGAIN', fiatMayBeLookedAtAgain(row)),
            ...allowed('RETURN_WITHDRAWAL', fiatMayBeReturned(row)),
            ...allowed('RECOVER_PAYMENT', fiatMayBeRecovered(row)),
            ...allowed('CLOSE', fiatMayBeClosed(row)),
          ],
        };
      }
      case 'CRYPTO': {
        const row = await this.prisma.cryptoTransaction.findUniqueOrThrow({
          where: { id },
        });
        return {
          facts: [
            fact('Amount', money(row.amount, row.tokenSymbol)),
            fact('Status', cryptoStatus(row)),
            fact('Network', row.blockchain),
            fact('Provider transaction', null, row.providerTransactionId),
            fact('Automatic checks so far', String(row.reconcileAttempts)),
          ],
          transaction: { kind: 'CRYPTO', id },
          possible: [],
        };
      }
      case 'TRADE': {
        const row = await this.prisma.cryptoTradeTransaction.findUniqueOrThrow({
          where: { id },
        });
        return {
          facts: [
            fact('Money', money(row.fiatAmount, row.fiatCurrency)),
            fact('Coins', money(row.cryptoAmount, row.cryptoCurrency)),
            fact('Status', row.saleState ?? row.status, row.providerStatus),
            fact('Order', row.reference, row.sequenceId ?? row.transactionId),
            fact('Automatic checks so far', String(row.reconcileAttempts)),
          ],
          transaction: { kind: 'TRADE', id },
          possible: [],
        };
      }
      case 'UNMATCHED_DEPOSIT': {
        const row = await this.prisma.unmatchedDeposit.findUniqueOrThrow({
          where: { id },
          include: {
            user: {
              select: {
                email: true,
                deletedAt: true,
                profile: { select: { currencyCode: true } },
              },
            },
          },
        });
        return {
          facts: [
            fact('Paid', null, money(row.amount, row.currency)),
            fact(
              'Reached us',
              null,
              row.amountSettled && money(row.amountSettled, row.currency),
            ),
            fact(
              'Currency',
              row.user?.profile?.currencyCode ?? null,
              row.currency,
            ),
            fact(
              'Email',
              row.user && maskEmail(row.user.email),
              row.customerEmail && maskEmail(row.customerEmail),
            ),
            fact('How it was paid', null, row.paymentType),
            fact(
              'Account',
              row.user && (row.user.deletedAt === null ? 'Open' : 'Closed'),
            ),
          ],
          transaction: null,
          possible: [
            ...allowed('CREDIT_DEPOSIT', depositMayBeCredited(row)),
            ...allowed('CLOSE', depositMayBeClosed(row)),
          ],
        };
      }
      case 'CHARGE': {
        const row = await this.prisma.pendingCharge.findUniqueOrThrow({
          where: { id },
        });
        return {
          facts: [
            fact('Status', null, maskFreeText(row.lastProviderStatus)),
            fact('Automatic checks so far', String(row.reconcileAttempts)),
            fact('Last checked', row.updatedAt?.toISOString() ?? null),
          ],
          transaction: null,
          possible: allowed('LOOK_AGAIN', chargeMayBeLookedAtAgain(row)),
        };
      }
      case 'MISSING_DEPOSIT': {
        const row = await this.prisma.missingWalletDeposit.findUniqueOrThrow({
          where: { id },
        });
        const { enabled } = walletDepositCheckConfig();
        return {
          facts: [
            // Ours: when we found it in the company's list. Theirs: when they say it was made.
            fact(
              'Listed',
              row.createdAt.toISOString(),
              row.listedAt?.toISOString() ?? null,
            ),
            fact('Last look found', null, maskFreeText(row.lastResult)),
            fact('Automatic checks so far', String(row.attempts)),
            fact(
              'Next look',
              enabled ? (row.nextLookAt?.toISOString() ?? null) : null,
            ),
          ],
          transaction: null,
          possible: [
            ...allowed(
              'LOOK_AGAIN',
              missingDepositMayBeLookedAtAgain(row, enabled),
            ),
            ...allowed('CLOSE', missingDepositMayBeClosed(row)),
          ],
        };
      }
    }
  }
}

const SOURCES_OF: Record<ReviewProposal, readonly ReviewSource[]> = {
  CREDIT_DEPOSIT: ['UNMATCHED_DEPOSIT'],
  RETURN_WITHDRAWAL: ['FIAT'],
  RECOVER_PAYMENT: ['FIAT'],
  CLOSE: CLOSABLE_SOURCES,
};

/** What each kind's handler reads (review-proposals.ts). */
function inputFor(
  action: ReviewProposal,
  { source, id }: Item,
  {
    customerId,
    refundReference,
  }: Pick<ProposeForReviewDto, 'customerId' | 'refundReference'>,
): Prisma.JsonObject {
  switch (action) {
    case 'CREDIT_DEPOSIT':
      return { depositId: id, customerId: customerId ?? null };
    case 'RETURN_WITHDRAWAL':
    case 'RECOVER_PAYMENT':
      return { transactionId: id };
    case 'CLOSE':
      return {
        source,
        id,
        ...(refundReference === undefined ? {} : { refundReference }),
      };
  }
}

const allowed = (action: ReviewAction, may: boolean): ReviewAction[] =>
  may ? [action] : [];
const fact = (
  label: string,
  ours: string | null,
  theirs: string | null = null,
): Fact => ({ label, ours, theirs });
/** In the audit log's sentences. */
const ITEM: Record<ReviewSource, string> = {
  FIAT: 'bank transaction',
  CRYPTO: 'crypto transaction',
  TRADE: 'trade',
  UNMATCHED_DEPOSIT: 'deposit nobody was found for',
  CHARGE: 'unfinished payment',
  MISSING_DEPOSIT: 'missing crypto deposit',
};

const money = (amount: Prisma.Decimal, currency: string) =>
  `${decimalString(amount)} ${currency}`;

const fromTransaction = (
  source: ReviewSource,
  shown: TransactionRow,
  row: { reviewReason: string | null },
): Omit<ReviewRow, 'openProposalId'> => ({
  id: shown.id,
  source,
  reason: row.reviewReason ? maskFreeText(row.reviewReason) : NO_REASON,
  amount: shown.amount,
  currency: shown.currency,
  customer: shown.customer,
  provider: shown.provider ?? NO_REASON,
  reference: shown.reference,
  waitingSince: shown.createdAt,
});

/** The filters as conditions on one table; null when nothing in it can match. */
function filtersFor(
  source: ReviewSource,
  { reason, currency, customerId }: AdminReviewsQueryDto,
): Prisma.Sql[] | null {
  // A charge that never became final, and a deposit we only have the company's id of, have no amount and no owner yet.
  const isBare = source === 'CHARGE' || source === 'MISSING_DEPOSIT';
  if (isBare && (currency || customerId)) return null;
  if (source === 'MISSING_DEPOSIT') {
    return reason === undefined || reason === MISSING_DEPOSIT_REASON
      ? []
      : null;
  }
  const isDeposit = source === 'UNMATCHED_DEPOSIT';
  const currencies: Record<ReviewSource, Prisma.Sql> = {
    FIAT: Prisma.sql`t.currency = ${currency}`,
    CRYPTO: Prisma.sql`t.token_symbol = ${currency}`,
    TRADE: Prisma.sql`(t.fiat_currency = ${currency} OR t.crypto_currency = ${currency})`,
    UNMATCHED_DEPOSIT: Prisma.sql`t.currency = ${currency}`,
    CHARGE: Prisma.sql`FALSE`,
    MISSING_DEPOSIT: Prisma.sql`FALSE`,
  };
  return [
    ...(reason
      ? [
          isDeposit
            ? Prisma.sql`t.reason::text = ${reason}`
            : Prisma.sql`t.review_reason = ${reason}`,
        ]
      : []),
    ...(currency ? [currencies[source]] : []),
    ...(customerId ? [Prisma.sql`t.user_id = ${customerId}::uuid`] : []),
  ];
}

/** Clears the flag so that the reconciler's scan, or the deposit check's, takes the row on its next run. What it was flagged with. */
async function handBack(
  tx: Prisma.TransactionClient,
  source: ReviewSource,
  id: string,
): Promise<string | null> {
  const due = { reconcileAttempts: 0, nextReconcileAt: new Date() };
  const refused = conflict(
    'This item cannot be checked automatically again, or it has changed.',
  );
  switch (source) {
    case 'FIAT': {
      await tx.$queryRaw`SELECT id FROM fiat_transactions WHERE id = ${id}::uuid FOR UPDATE`;
      const row = await tx.fiatTransaction.findUnique({ where: { id } });
      if (!row || !fiatMayBeLookedAtAgain(row)) throw refused;
      await tx.fiatTransaction.update({
        where: { id },
        data: { needsReview: false, reviewReason: null, ...due },
      });
      return row.reviewReason;
    }
    case 'CHARGE': {
      await tx.$queryRaw`SELECT id FROM pending_charges WHERE id = ${id}::uuid FOR UPDATE`;
      const row = await tx.pendingCharge.findUnique({ where: { id } });
      if (!row || !chargeMayBeLookedAtAgain(row)) throw refused;
      await tx.pendingCharge.update({
        where: { id },
        data: {
          status: PendingChargeStatus.OPEN,
          reviewReason: null,
          closedAt: null,
          ...due,
        },
      });
      return row.reviewReason;
    }
    case 'MISSING_DEPOSIT': {
      // The check closes a row with one conditional UPDATE: it either came first, and this reads a closed row, or waits for
      // this and closes the row all the same.
      await tx.$queryRaw`SELECT id FROM missing_wallet_deposits WHERE id = ${id}::uuid FOR UPDATE`;
      const row = await tx.missingWalletDeposit.findUnique({ where: { id } });
      const { enabled } = walletDepositCheckConfig();
      if (!row || !missingDepositMayBeLookedAtAgain(row, enabled)) {
        throw refused;
      }
      await tx.missingWalletDeposit.update({
        where: { id },
        data: {
          status: MissingDepositStatus.OPEN,
          attempts: 0,
          nextLookAt: due.nextReconcileAt,
        },
      });
      return MISSING_DEPOSIT_REASON;
    }
    case 'CRYPTO':
    case 'TRADE':
    case 'UNMATCHED_DEPOSIT':
      throw refused;
  }
}
