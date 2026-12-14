import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, TransactionStatus, TransactionType } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { decimalString } from '../../../utils/decimal.util';
import { exactCustomer } from '../customers/customer-search';
import {
  afterCursor,
  type Cursor,
  cursorTime,
  decodeCursor,
  mergeNewestFirst,
  pageOf,
} from '../shared/cursor';
import { allOf, anywhere, readPeriod, within } from '../shared/list.dto';
import { maskAccount, maskAddress, maskFreeText } from '../shared/mask';
import {
  type AdminPeriodDto,
  type AdminTransactionsQueryDto,
  TRANSACTION_KINDS,
  type TransactionKind,
} from './admin-transactions.dto';
import {
  CRYPTO_ROW,
  CRYPTO_STATUS,
  cryptoRow,
  explorerUrl,
  FIAT_ROW,
  fiatRow,
  TRADE_ROW,
  type TransactionRow,
  tradeRow,
} from './transaction-rows';

const DAY_MS = 24 * 60 * 60 * 1000;
const SUMMARY_DEFAULT_DAYS = 30;
const SUMMARY_MAX_DAYS = 366;
const MAX_RELATED = 10;
/** An email, phone, id or username points at one customer; an unverified phone can be on several. */
const MAX_CUSTOMERS_FOUND = 20;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const TIME = Prisma.sql`t.created_at`;
const TABLES: Record<TransactionKind, Prisma.Sql> = {
  FIAT: Prisma.sql`fiat_transactions`,
  CRYPTO: Prisma.sql`crypto_transactions`,
  TRADE: Prisma.sql`crypto_trade_transactions`,
};
/** Columns a person may be holding a number from, each indexed. */
const SEARCHED: Record<TransactionKind, readonly Prisma.Sql[]> = {
  FIAT: [Prisma.sql`t.reference`, Prisma.sql`t.transaction_group_id`],
  CRYPTO: [Prisma.sql`t.reference`, Prisma.sql`t.hash`],
  TRADE: [Prisma.sql`t.reference`, Prisma.sql`t.sequence_id`],
};
/** The (provider, provider_transaction_id) indexes need the provider too; these are all that are ever written. */
const PROVIDERS: Record<TransactionKind, Prisma.Sql | null> = {
  FIAT: Prisma.sql`ARRAY['flutterWave', 'TENCOINX']`,
  CRYPTO: Prisma.sql`enum_range(NULL::"WalletProviderId")`,
  TRADE: null,
};

/** What "still open" means in each table. Indexes (status, created_at) and (type, status). */
const STILL_OPEN: Record<TransactionKind, Prisma.Sql> = {
  FIAT: Prisma.sql`t.status IN ('PENDING', 'PROCESSING')`,
  CRYPTO: Prisma.sql`t.type IN ('WITHDRAW', 'DEPOSIT') AND t.status = 'pending'`,
  TRADE: Prisma.sql`t.status IN ('PENDING', 'PROCESSING')`,
};
/** Open for longer than so many hours, set aside or not: the list's filter and the dashboard's count (B331). */
const openFor = (kind: TransactionKind, hours: number): Prisma.Sql =>
  Prisma.sql`(${STILL_OPEN[kind]} AND t.created_at < now() - make_interval(hours => ${hours}::int))`;

type Found = Cursor & { kind: TransactionKind };
type TimelineStep = { at: Date; label: string; detail: string | null };
type Related = {
  kind: TransactionKind;
  id: string;
  reference: string;
  label: string;
};
type Detail = {
  networkFee: string | null;
  /** What networkFee is in (B313). */
  networkFeeCurrency: string | null;
  /** What was taken back of a withdrawal the bank paid after we had refunded it (B318); null on anything but a bank transaction. */
  recoveredAmount: string | null;
  counterparty: string | null;
  txHash: string | null;
  explorerUrl: string | null;
  providerReference: string | null;
  reviewReason: string | null;
  timeline: { at: string; label: string; detail: string | null }[];
  related: Related[];
};

/** Every transaction of every customer, from three tables as one list. Reads only. */
@Injectable()
export class AdminTransactionsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * One list under one cursor: each table gives its own next `limit + 1` rows after it, and the first of them all together
   * are the page. A row is after the cursor or not whatever its table, so none is skipped or repeated, ties included.
   * O(tables * limit) rows read, whatever the page.
   */
  async list(query: AdminTransactionsQueryDto) {
    const { limit } = query;
    const cursor = decodeCursor(query.cursor);
    const period = readPeriod(query);
    const customers =
      query.search === undefined ? [] : await this.customersFor(query.search);
    const kinds: readonly TransactionKind[] = query.kind
      ? [query.kind]
      : TRANSACTION_KINDS;

    const lists = await Promise.all(
      kinds.map(async (kind): Promise<Found[]> => {
        const filters = filtersFor(kind, query, customers);
        if (filters === null) return [];
        const where = allOf([
          afterCursor(cursor, TIME, Prisma.sql`t.id`),
          ...within(TIME, period),
          ...filters,
        ]);
        const rows = await this.prisma.$queryRaw<Cursor[]>`
          SELECT t.id, ${cursorTime(TIME)} AS at FROM ${TABLES[kind]} t WHERE ${where}
          ORDER BY t.created_at DESC, t.id DESC LIMIT ${limit + 1}`;
        return rows.map((row) => ({ ...row, kind }));
      }),
    );
    const { rows, nextCursor } = pageOf(
      mergeNewestFirst(lists, limit + 1),
      limit,
    );
    return { data: await this.load(rows), nextCursor };
  }

  /** How many the list shows for `openForHours`, over the three kinds. */
  async countOpenFor(hours: number): Promise<number> {
    const counts = TRANSACTION_KINDS.map(
      (kind) =>
        Prisma.sql`(SELECT count(*) FROM ${TABLES[kind]} t WHERE ${openFor(kind, hours)})`,
    );
    const [row] = await this.prisma.$queryRaw<{ count: number }[]>`
      SELECT (${Prisma.join(counts, ' + ')})::int AS count`;
    return row.count;
  }

  /** Per kind and currency, never added across them. The last 30 days unless told; at most a year and a day. */
  async summary(query: AdminPeriodDto) {
    const asked = readPeriod(query);
    const before = asked.before ?? new Date();
    const from =
      asked.from ?? new Date(before.getTime() - SUMMARY_DEFAULT_DAYS * DAY_MS);
    if (before.getTime() - from.getTime() > SUMMARY_MAX_DAYS * DAY_MS) {
      throw new BadRequestException([
        `the period can be at most ${SUMMARY_MAX_DAYS} days`,
      ]);
    }
    return { byKind: await this.totals({ from, before }) };
  }

  /**
   * What was created in a period, per kind and currency, from one pass over each table's created_at index. `total` is the
   * principal that moved: of what is COMPLETED, and of a FAILED withdrawal what was taken back since (B318).
   */
  async totals(period: { from: Date; before: Date }) {
    const created = allOf(within(TIME, period));
    const rows = await this.prisma.$queryRaw<
      {
        kind: TransactionKind;
        currency: string;
        count: number;
        total: Prisma.Decimal;
        pending: number;
        failed: number;
      }[]
    >`
      SELECT kind, currency, count(*)::int AS count,
        coalesce(sum(CASE status WHEN 'COMPLETED' THEN amount ELSE recovered END), 0) AS total,
        count(*) FILTER (WHERE status IN ('PENDING', 'PROCESSING'))::int AS pending,
        count(*) FILTER (WHERE status IN ('FAILED', 'CANCELLED'))::int AS failed
      FROM (
        SELECT 'FIAT' AS kind, t.currency, t.amount, t.status::text AS status, LEAST(t.recovered_amount, t.amount) AS recovered
        FROM fiat_transactions t WHERE ${created}
        UNION ALL
        SELECT 'CRYPTO', t.token_symbol, t.amount,
          CASE t.status WHEN 'success' THEN 'COMPLETED' WHEN 'failed' THEN 'FAILED' WHEN 'pending' THEN 'PENDING' END, 0
        FROM crypto_transactions t WHERE ${created}
        UNION ALL
        SELECT 'TRADE',
          CASE t.type WHEN 'SELL_CRYPTO' THEN t.crypto_currency ELSE t.fiat_currency END,
          CASE t.type WHEN 'SELL_CRYPTO' THEN t.crypto_amount ELSE t.fiat_amount END,
          t.status::text, 0
        FROM crypto_trade_transactions t WHERE ${created}
      ) all_kinds
      GROUP BY kind, currency ORDER BY kind, currency`;
    return rows.map((row) => ({
      ...row,
      total: decimalString(row.total, row.kind === 'FIAT' ? 2 : 0),
    }));
  }

  async get(
    kind: TransactionKind,
    id: string,
  ): Promise<TransactionRow & Detail> {
    const [row] = await this.load([{ kind, id }]);
    if (!row) throw new NotFoundException('Transaction not found');
    switch (kind) {
      case 'FIAT':
        return { ...row, ...(await this.fiatDetail(id)) };
      case 'CRYPTO':
        return { ...row, ...(await this.cryptoDetail(id)) };
      case 'TRADE':
        return { ...row, ...(await this.tradeDetail(id)) };
    }
  }

  /** The rows in full, in the order given: one query per kind. */
  async load(
    found: readonly { kind: TransactionKind; id: string }[],
  ): Promise<TransactionRow[]> {
    const where = (kind: TransactionKind) => ({
      id: { in: found.filter((row) => row.kind === kind).map(({ id }) => id) },
    });
    const [fiat, crypto, trades] = await Promise.all([
      this.prisma.fiatTransaction.findMany({
        where: where('FIAT'),
        include: FIAT_ROW,
      }),
      this.prisma.cryptoTransaction.findMany({
        where: where('CRYPTO'),
        include: CRYPTO_ROW,
      }),
      this.prisma.cryptoTradeTransaction.findMany({
        where: where('TRADE'),
        include: TRADE_ROW,
      }),
    ]);
    const byKey = new Map(
      [
        ...fiat.map(fiatRow),
        ...crypto.map(cryptoRow),
        ...trades.map(tradeRow),
      ].map((row) => [`${row.kind}:${row.id}`, row]),
    );
    return found.flatMap(({ kind, id }) => byKey.get(`${kind}:${id}`) ?? []);
  }

  /** The customers a search names exactly. By part of a name is what the customer list is for. */
  private async customersFor(search: string): Promise<string[]> {
    // The same text with nothing wild in it: ILIKE only to ignore case, and to use the trigram index.
    const username = anywhere(search).slice(1, -1);
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT u.id FROM users u
      WHERE ${Prisma.join([...exactCustomer(search), Prisma.sql`u.username ILIKE ${username}`], ' OR ')}
      LIMIT ${MAX_CUSTOMERS_FOUND}`;
    return rows.map(({ id }) => id);
  }

  private async fiatDetail(id: string): Promise<Detail> {
    const row = await this.prisma.fiatTransaction.findUniqueOrThrow({
      where: { id },
      include: {
        counterparty: { select: { fullName: true, username: true } },
        balanceHistories: { orderBy: { sequence: 'asc' }, take: MAX_RELATED },
      },
    });
    const group = row.transactionGroupId
      ? await this.prisma.fiatTransaction.findMany({
          where: {
            transactionGroupId: row.transactionGroupId,
            id: { not: id },
          },
          select: { id: true, reference: true, type: true },
          orderBy: { id: 'asc' },
          take: MAX_RELATED,
        })
      : [];
    const ends: Partial<Record<TransactionStatus, string>> = {
      COMPLETED: 'Completed',
      FAILED: 'Failed',
      CANCELLED: 'Cancelled',
    };
    const end = ends[row.status];
    return {
      networkFee: null,
      networkFeeCurrency: null,
      recoveredAmount: decimalString(row.recoveredAmount, 2),
      counterparty: row.counterparty
        ? (row.counterparty.username ?? row.counterparty.fullName)
        : row.counterpartyLabel
          ? maskFreeText(row.counterpartyLabel)
          : null,
      txHash: null,
      explorerUrl: null,
      providerReference: row.providerTransactionId ?? row.providerReference,
      reviewReason: reviewReason(row),
      timeline: timeline([
        { at: row.createdAt, label: 'Created', detail: null },
        ...row.balanceHistories.map((entry) => ({
          at: entry.createdAt,
          label: entry.afterBalance.greaterThan(entry.beforeBalance)
            ? 'Added to the wallet'
            : 'Taken from the wallet',
          detail: `${decimalString(entry.amount, 2)} ${entry.currency}`,
        })),
        ...(end && row.confirmedAt
          ? [{ at: row.confirmedAt, label: end, detail: null }]
          : []),
      ]),
      related: group.map((other) => ({
        kind: 'FIAT',
        id: other.id,
        reference: other.reference,
        label:
          other.type === TransactionType.RECEIVE
            ? 'What the recipient got'
            : 'The other side',
      })),
    };
  }

  private async cryptoDetail(id: string): Promise<Detail> {
    const row = await this.prisma.cryptoTransaction.findUniqueOrThrow({
      where: { id },
      include: { saleTrade: { select: { id: true, reference: true } } },
    });
    return {
      networkFee: row.networkFee && decimalString(row.networkFee),
      networkFeeCurrency: row.networkFee && row.tokenSymbol,
      recoveredAmount: null,
      counterparty: maskAddress(
        row.type === TransactionType.DEPOSIT ? row.fromAddress : row.toAddress,
      ),
      txHash: row.hash,
      explorerUrl: explorerUrl(row.blockchain, row.hash),
      providerReference: row.providerTransactionId,
      reviewReason: reviewReason(row),
      timeline: timeline([
        { at: row.createdAt, label: 'Created', detail: null },
        ...(row.confirmedAt &&
        row.status === CRYPTO_STATUS.get(TransactionStatus.COMPLETED)
          ? [{ at: row.confirmedAt, label: 'Confirmed', detail: null }]
          : []),
      ]),
      related: row.saleTrade
        ? [
            {
              kind: 'TRADE',
              ...row.saleTrade,
              label: 'The sale this was sent for',
            },
          ]
        : [],
    };
  }

  private async tradeDetail(id: string): Promise<Detail> {
    const row = await this.prisma.cryptoTradeTransaction.findUniqueOrThrow({
      where: { id },
      include: {
        payoutAccount: { select: { bankName: true, accountNumber: true } },
        cryptoTransaction: {
          select: {
            id: true,
            reference: true,
            hash: true,
            blockchain: true,
            status: true,
            confirmedAt: true,
          },
        },
        mobileMoneyCharge: { select: { startedAt: true } },
      },
    });
    const sent = row.cryptoTransaction;
    const arrived =
      sent && sent.status === CRYPTO_STATUS.get(TransactionStatus.COMPLETED)
        ? sent.confirmedAt
        : null;
    const charged = row.mobileMoneyCharge?.startedAt;
    return {
      networkFee: decimalString(row.networkFee),
      networkFeeCurrency: row.cryptoCurrency,
      recoveredAmount: null,
      counterparty: row.payoutAccount
        ? `${row.payoutAccount.bankName} ${maskAccount(row.payoutAccount.accountNumber)}`
        : maskAddress(row.walletAddress),
      txHash: sent?.hash ?? null,
      explorerUrl: sent ? explorerUrl(sent.blockchain, sent.hash) : null,
      providerReference: row.sequenceId ?? row.transactionId,
      reviewReason: reviewReason(row),
      timeline: timeline([
        { at: row.createdAt, label: 'Created', detail: null },
        ...(charged
          ? [
              {
                at: charged,
                label: 'Mobile money payment started',
                detail: null,
              },
            ]
          : []),
        ...(arrived
          ? [{ at: arrived, label: 'Crypto transfer confirmed', detail: null }]
          : []),
        ...(row.saleReopenedAt
          ? [
              {
                at: row.saleReopenedAt,
                label: 'Reopened: the crypto was sent after all',
                detail: null,
              },
            ]
          : []),
        ...(row.completedAt && row.status === TransactionStatus.COMPLETED
          ? [{ at: row.completedAt, label: 'Completed', detail: null }]
          : []),
      ]),
      related: sent
        ? [
            {
              kind: 'CRYPTO',
              id: sent.id,
              reference: sent.reference,
              label: 'The crypto sent for this sale',
            },
          ]
        : [],
    };
  }
}

/** Only steps with a time that was stored when they happened. `updated_at` is never one: any write moves it. */
const timeline = (steps: TimelineStep[]): Detail['timeline'] =>
  steps
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .map((step) => ({ ...step, at: step.at.toISOString() }));

const reviewReason = (row: {
  needsReview: boolean;
  reviewReason: string | null;
}) =>
  row.needsReview && row.reviewReason ? maskFreeText(row.reviewReason) : null;

/** The filters as conditions on one table; null when nothing in it can match. */
function filtersFor(
  kind: TransactionKind,
  query: AdminTransactionsQueryDto,
  customers: readonly string[],
): Prisma.Sql[] | null {
  const filters: Prisma.Sql[] = [];
  if (query.type)
    filters.push(Prisma.sql`t.type = ${query.type}::"TransactionType"`);
  if (query.status) {
    if (kind === 'CRYPTO') {
      const stored = CRYPTO_STATUS.get(query.status);
      if (stored === undefined) return null;
      filters.push(Prisma.sql`t.status = ${stored}`);
    } else {
      filters.push(Prisma.sql`t.status = ${query.status}::"TransactionStatus"`);
    }
  }
  if (query.currency) {
    filters.push(
      {
        FIAT: Prisma.sql`t.currency = ${query.currency}`,
        CRYPTO: Prisma.sql`t.token_symbol = ${query.currency}`,
        TRADE: Prisma.sql`(t.fiat_currency = ${query.currency} OR t.crypto_currency = ${query.currency})`,
      }[kind],
    );
  }
  if (query.customerId)
    filters.push(Prisma.sql`t.user_id = ${query.customerId}::uuid`);
  if (query.needsReview) {
    filters.push(
      query.needsReview === 'true'
        ? Prisma.sql`t.needs_review`
        : Prisma.sql`NOT t.needs_review`,
    );
  }
  if (query.openForHours !== undefined)
    filters.push(openFor(kind, query.openForHours));
  if (query.search !== undefined) {
    const { search } = query;
    const providers = PROVIDERS[kind];
    const texts = [
      ...new Set([search, search.toUpperCase(), search.toLowerCase()]),
    ];
    filters.push(
      Prisma.sql`(${Prisma.join(
        [
          ...SEARCHED[kind].map(
            (column) => Prisma.sql`${column} = ANY(${texts}::text[])`,
          ),
          ...(providers
            ? [
                Prisma.sql`(t.provider = ANY(${providers}) AND t.provider_transaction_id = ANY(${texts}::text[]))`,
              ]
            : []),
          ...(UUID.test(search) ? [Prisma.sql`t.id = ${search}::uuid`] : []),
          ...(customers.length
            ? [Prisma.sql`t.user_id = ANY(${[...customers]}::uuid[])`]
            : []),
        ],
        ' OR ',
      )})`,
    );
  }
  return filters;
}
