import { Prisma } from '@prisma/client';
import { CRYPTO_TX_STATUS } from './crypto-wallet-lock';

/**
 * What a customer can send, for every balance at once (B253, B298). The rule is the one the withdrawal path decides by,
 * under its lock (CryptoService.availableBalance): the company's last reported balance, less every pending withdrawal of
 * the token from that wallet. These figures are read without the lock, so they are to show, never to act on.
 *
 * Added here: never below 0 (the company can report a balance that already lacks a withdrawal still pending with us), and
 * 0 for a wallet that only receives, which nothing can be sent from.
 *
 * Each function is one statement, so balances and holds are of one moment. O(b + t) for the customer's b balances and t
 * transactions, by the user_id indexes.
 */
type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

const AVAILABLE = Prisma.sql`
  CASE WHEN w.status = 'ACTIVE' THEN GREATEST(b.balance - COALESCE(held.amount, 0), 0) ELSE 0 END`;

const balancesOf = (userId: string) => Prisma.sql`
  crypto_wallet_balances b
  JOIN crypto_wallets w ON w.id = b.crypto_wallet_id
  LEFT JOIN (
    SELECT crypto_wallet_id, UPPER(token_symbol) AS token, SUM(amount) AS amount
    FROM crypto_transactions
    WHERE user_id = ${userId}::uuid AND type = 'WITHDRAW' AND status = ${CRYPTO_TX_STATUS.PENDING}
    GROUP BY crypto_wallet_id, UPPER(token_symbol)
  ) held ON held.crypto_wallet_id = b.crypto_wallet_id AND held.token = UPPER(b.token_symbol)
  WHERE b.user_id = ${userId}::uuid`;

export type WithdrawableLine = {
  tokenSymbol: string;
  tokenName: string;
  decimals: number;
  chain: string;
  balance: Prisma.Decimal;
  available: Prisma.Decimal;
};

/** The balances in the wallets the customer sends from, one line per token and chain, oldest first; empty ones left out. */
export function withdrawableLines(
  db: Db,
  userId: string,
): Promise<WithdrawableLine[]> {
  return db.$queryRaw<WithdrawableLine[]>`
    SELECT b.token_symbol AS "tokenSymbol", b.token_name AS "tokenName", b.decimals, b.chain,
           b.balance, ${AVAILABLE} AS available
    FROM ${balancesOf(userId)} AND w.status = 'ACTIVE' AND b.balance <> 0
    ORDER BY b.created_at, b.id`;
}

export type PortfolioHolding = {
  tokenSymbol: string;
  tokenName: string;
  balance: Prisma.Decimal;
  available: Prisma.Decimal;
};

/** Everything the customer holds, one line per token, over every wallet. `chain` is a stored chain (its slug). */
export function portfolioHoldings(
  db: Db,
  userId: string,
  { token, chain }: { token: string | null; chain: string | null },
): Promise<PortfolioHolding[]> {
  return db.$queryRaw<PortfolioHolding[]>`
    SELECT b.token_symbol AS "tokenSymbol", MIN(b.token_name) AS "tokenName",
           SUM(b.balance) AS balance, SUM(${AVAILABLE}) AS available
    FROM ${balancesOf(userId)}
      AND (${token}::text IS NULL OR UPPER(b.token_symbol) = UPPER(${token}::text))
      AND (${chain}::text IS NULL OR b.chain = ${chain}::text)
    GROUP BY b.token_symbol
    ORDER BY b.token_symbol`;
}
