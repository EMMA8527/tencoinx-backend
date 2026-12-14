import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, type WalletProviderId } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { decimalString, fiatString } from '../../../utils/decimal.util';
import { CRYPTO_TX_STATUS } from '../../crypto/lib/crypto-wallet-lock';
import { WALLET_PROVIDER_NAMES } from '../../crypto/lib/wallet-provider-keys';
import { customerSearch } from '../customers/customer-search';
import { allOf } from '../shared/list.dto';
import type { AdminWalletsQueryDto } from './admin-wallets.dto';

/**
 * Every customer's wallet in a currency, as the ledger has it: the newest row of each (user_id, currency). It hops from one
 * wallet to the next along the unique index (user_id, currency, sequence), so it reads one row a wallet, not the history:
 * O(wallets * log rows).
 */
const FIAT_WALLETS = Prisma.sql`
  wallets AS (
    (SELECT user_id, currency, after_balance AS balance, created_at
     FROM fiat_balance_histories ORDER BY user_id DESC, currency DESC, sequence DESC LIMIT 1)
    UNION ALL
    SELECT next.user_id, next.currency, next.balance, next.created_at FROM wallets, LATERAL (
      SELECT h.user_id, h.currency, h.after_balance AS balance, h.created_at
      FROM fiat_balance_histories h
      WHERE (h.user_id, h.currency) < (wallets.user_id, wallets.currency)
      ORDER BY h.user_id DESC, h.currency DESC, h.sequence DESC LIMIT 1) next
  )`;
/** The same for the customers a search finds: their own rows only. Index (user_id, currency, sequence). */
const walletsOf = (search: string) => Prisma.sql`
  wallets AS (
    SELECT DISTINCT ON (h.user_id, h.currency) h.user_id, h.currency, h.after_balance AS balance, h.created_at
    FROM fiat_balance_histories h WHERE h.user_id IN (SELECT u.id FROM users u WHERE ${customerSearch(search)})
    ORDER BY h.user_id, h.currency, h.sequence DESC
  )`;
/** Taken from the wallet, and not yet with the bank. */
const FIAT_LOCKED = Prisma.sql`
  fiat_transactions t WHERE t.type = 'WITHDRAW' AND t.status IN ('PENDING', 'PROCESSING')`;
/** Still inside the reported balance, and on its way out of it (CryptoService.availableBalance). */
const CRYPTO_HELD = Prisma.sql`
  crypto_transactions t WHERE t.type = 'WITHDRAW' AND t.status = ${CRYPTO_TX_STATUS.PENDING}`;

type Place = { balance: string; key: string };
type WalletRow = {
  customer: { id: string; fullName: string; username: string | null };
  currency: string;
  network: string | null;
  provider: string | null;
  balance: string;
  locked: string;
  updatedAt: string;
};

/** What customers hold, from the ledger for money and from the last reported balances for coins. Reads only. */
@Injectable()
export class AdminWalletsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * One currency or coin a line, never added across. Every number is of the same moment: one snapshot. Closed accounts are
   * in it: what is in their wallets is still owed.
   */
  async summary() {
    return this.prisma.$transaction(
      async (tx) => {
        const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT now()`;
        const fiat = await tx.$queryRaw<
          {
            currency: string;
            customers: number;
            total: Prisma.Decimal;
            locked: Prisma.Decimal;
          }[]
        >`
          WITH RECURSIVE ${FIAT_WALLETS},
          held AS (SELECT t.currency, sum(t.total_amount) AS locked FROM ${FIAT_LOCKED} GROUP BY t.currency),
          balances AS (SELECT currency, count(*) FILTER (WHERE balance > 0)::int AS customers, sum(balance) AS total
            FROM wallets GROUP BY currency)
          SELECT currency, coalesce(b.customers, 0) AS customers, coalesce(b.total, 0) AS total,
            coalesce(h.locked, 0) AS locked
          FROM balances b FULL JOIN held h USING (currency) ORDER BY currency`;
        const crypto = await tx.$queryRaw<
          {
            token: string;
            network: string;
            provider: WalletProviderId;
            customers: number;
            total: Prisma.Decimal;
            held: Prisma.Decimal;
          }[]
        >`
          WITH held AS (
            SELECT upper(t.token_symbol) AS token, w.chain AS network, w.provider, sum(t.amount) AS held
            FROM (SELECT t.token_symbol, t.crypto_wallet_id, t.amount FROM ${CRYPTO_HELD}) t
            JOIN crypto_wallets w ON w.id = t.crypto_wallet_id GROUP BY 1, 2, 3),
          balances AS (
            SELECT b.token_symbol AS token, b.chain AS network, w.provider,
              count(DISTINCT b.user_id) FILTER (WHERE b.balance > 0)::int AS customers, sum(b.balance) AS total
            FROM crypto_wallet_balances b JOIN crypto_wallets w ON w.id = b.crypto_wallet_id GROUP BY 1, 2, 3)
          SELECT token, network, provider, coalesce(b.customers, 0) AS customers, coalesce(b.total, 0) AS total,
            coalesce(h.held, 0) AS held
          FROM balances b FULL JOIN held h USING (token, network, provider)
          ORDER BY token, network, provider`;
        return {
          fiat: fiat.map((row) => ({
            ...row,
            total: fiatString(row.total),
            locked: fiatString(row.locked),
          })),
          crypto: crypto.map((row) => ({
            token: row.token,
            network: row.network,
            provider: WALLET_PROVIDER_NAMES[row.provider],
            customers: row.customers,
            total: decimalString(row.total),
            held: decimalString(row.held),
          })),
          asOf: now.toISOString(),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /** Wallets with something in them, the largest number first. Numbers of two currencies do not compare: filter by one. */
  list(query: AdminWalletsQueryDto) {
    if (query.type === 'CRYPTO') return this.crypto(query);
    if (query.network !== undefined) {
      throw new BadRequestException(['network is only for type=CRYPTO']);
    }
    return this.fiat(query);
  }

  private async fiat({
    limit,
    cursor,
    currency,
    search,
  }: AdminWalletsQueryDto) {
    const after = decodePlace(cursor);
    const rows = await this.prisma.$queryRaw<
      {
        userId: string;
        fullName: string;
        username: string | null;
        currency: string;
        balance: Prisma.Decimal;
        at: Date;
      }[]
    >`
      WITH RECURSIVE ${search === undefined ? FIAT_WALLETS : walletsOf(search)}
      SELECT u.id AS "userId", u.full_name AS "fullName", u.username, w.currency, w.balance, w.created_at AS at
      FROM wallets w JOIN users u ON u.id = w.user_id
      WHERE ${allOf([
        Prisma.sql`w.balance > 0`,
        ...(after
          ? [
              Prisma.sql`(w.balance, w.user_id || ':' || w.currency) < (${after.balance}::numeric, ${after.key})`,
            ]
          : []),
        ...(currency ? [Prisma.sql`w.currency = ${currency}`] : []),
      ])}
      ORDER BY w.balance DESC, w.user_id || ':' || w.currency DESC LIMIT ${limit + 1}`;
    const page = rows.slice(0, limit);
    const held = await this.prisma.$queryRaw<
      { userId: string; currency: string; locked: Prisma.Decimal }[]
    >`
      SELECT t.user_id AS "userId", t.currency, sum(t.total_amount) AS locked FROM ${FIAT_LOCKED}
        AND t.user_id = ANY(${page.map((row) => row.userId)}::uuid[]) GROUP BY 1, 2`;
    const locked = new Map(
      held.map((row) => [`${row.userId}:${row.currency}`, row.locked]),
    );
    return answer(
      page.map((row) => {
        const key = `${row.userId}:${row.currency}`;
        return {
          place: { balance: row.balance.toFixed(), key },
          shown: {
            customer: personOf(row),
            currency: row.currency,
            network: null,
            provider: null,
            balance: fiatString(row.balance),
            locked: fiatString(locked.get(key) ?? new Prisma.Decimal(0)),
            updatedAt: row.at.toISOString(),
          },
        };
      }),
      rows.length > limit,
    );
  }

  private async crypto({
    limit,
    cursor,
    currency,
    network,
    search,
  }: AdminWalletsQueryDto) {
    const after = decodePlace(cursor);
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        walletId: string;
        userId: string;
        fullName: string;
        username: string | null;
        token: string;
        chain: string;
        provider: WalletProviderId;
        balance: Prisma.Decimal;
        at: Date;
      }[]
    >`
      SELECT b.id, b.crypto_wallet_id AS "walletId", u.id AS "userId", u.full_name AS "fullName", u.username,
        b.token_symbol AS token, b.chain, w.provider, b.balance, coalesce(b.balance_as_of, b.updated_at, b.created_at) AS at
      FROM crypto_wallet_balances b JOIN users u ON u.id = b.user_id
        JOIN crypto_wallets w ON w.id = b.crypto_wallet_id
      WHERE ${allOf([
        Prisma.sql`b.balance > 0`,
        ...(after
          ? [
              Prisma.sql`(b.balance, b.id::text) < (${after.balance}::numeric, ${after.key})`,
            ]
          : []),
        ...(currency ? [Prisma.sql`b.token_symbol = ${currency}`] : []),
        ...(network ? [Prisma.sql`b.chain = ${network}`] : []),
        ...(search === undefined ? [] : [customerSearch(search)]),
      ])}
      ORDER BY b.balance DESC, b.id::text DESC LIMIT ${limit + 1}`;
    const page = rows.slice(0, limit);
    const held = await this.prisma.$queryRaw<
      { walletId: string; token: string; held: Prisma.Decimal }[]
    >`
      SELECT t.crypto_wallet_id AS "walletId", upper(t.token_symbol) AS token, sum(t.amount) AS held
      FROM ${CRYPTO_HELD} AND t.crypto_wallet_id = ANY(${page.map((row) => row.walletId)}::uuid[]) GROUP BY 1, 2`;
    const locked = new Map(
      held.map((row) => [`${row.walletId}:${row.token}`, row.held]),
    );
    return answer(
      page.map((row) => ({
        place: { balance: row.balance.toFixed(), key: row.id },
        shown: {
          customer: personOf(row),
          currency: row.token,
          network: row.chain,
          provider: WALLET_PROVIDER_NAMES[row.provider],
          balance: decimalString(row.balance),
          locked: decimalString(
            locked.get(`${row.walletId}:${row.token}`) ?? new Prisma.Decimal(0),
          ),
          updatedAt: row.at.toISOString(),
        },
      })),
      rows.length > limit,
    );
  }
}

const personOf = (row: {
  userId: string;
  fullName: string;
  username: string | null;
}) => ({ id: row.userId, fullName: row.fullName, username: row.username });

function answer(
  rows: readonly { place: Place; shown: WalletRow }[],
  more: boolean,
): { data: WalletRow[]; nextCursor: string | null } {
  const last = rows.at(-1);
  return {
    data: rows.map(({ shown }) => shown),
    nextCursor:
      more && last
        ? Buffer.from(`${last.place.balance}|${last.place.key}`).toString(
            'base64url',
          )
        : null,
  };
}

const BALANCE = /^\d{1,24}(\.\d{1,18})?$/;
const KEY = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(:[A-Z0-9]{2,12})?$/;

/** Where a page ended: the exact balance and the wallet. A balance that moves between two pages can move a wallet past it. */
function decodePlace(text: string | undefined): Place | null {
  if (text === undefined) return null;
  const [balance, key, ...rest] = Buffer.from(text, 'base64url')
    .toString('utf8')
    .split('|');
  if (rest.length > 0 || !BALANCE.test(balance) || !KEY.test(key ?? '')) {
    throw new BadRequestException('cursor is not valid');
  }
  return { balance, key };
}
