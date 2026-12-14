import { BadRequestException } from '@nestjs/common';
import { Prisma, TransactionType } from '@prisma/client';
import { fiatString } from '../../../utils/decimal.util';

/**
 * The fiat ledger: one append-only chain of FiatBalanceHistory rows per user and currency.
 *
 * Invariants, for every chain:
 * - sequence runs 1, 2, 3, ... without gaps (unique index)
 * - beforeBalance equals the previous row's afterBalance, or 0 on the first row
 * - afterBalance is never negative (check constraint)
 */

type LedgerReader = Pick<Prisma.TransactionClient, 'fiatBalanceHistory'>;

export type FiatLedgerEntry = {
  userId: string;
  currency: string;
  direction: 'credit' | 'debit';
  /** Positive, at most two decimals. */
  amount: Prisma.Decimal;
  source: TransactionType;
  transactionId: string;
  transactionGroupId: string | null;
  reference: string;
  description: string;
  reason?: string;
};

function latestEntry(db: LedgerReader, userId: string, currency: string) {
  return db.fiatBalanceHistory.findFirst({
    where: { userId, currency },
    orderBy: { sequence: 'desc' },
    select: { sequence: true, afterBalance: true },
  });
}

/** The balance with the wallet locked: it stays this until the transaction ends. O(1), one index lookup. */
export async function lockedFiatBalance(
  tx: Prisma.TransactionClient,
  wallet: Pick<FiatLedgerEntry, 'userId' | 'currency'>,
): Promise<Prisma.Decimal> {
  await lockFiatWallets(tx, [wallet]);
  const latest = await latestEntry(tx, wallet.userId, wallet.currency);
  return latest?.afterBalance ?? new Prisma.Decimal(0);
}

/** Current balance, for display only. Spending checks happen in postFiatEntries, under the wallet lock. */
export async function getFiatBalance(
  db: LedgerReader,
  userId: string,
  currency: string,
): Promise<string> {
  const latest = await latestEntry(db, userId, currency);
  return latest ? fiatString(latest.afterBalance) : '0';
}

/**
 * Appends entries to the ledger. Must run inside a transaction, together with the records the entries belong to: a debit
 * larger than the balance throws and rolls all of it back. The ids of the new entries, in the order given.
 */
export async function postFiatEntries(
  tx: Prisma.TransactionClient,
  entries: FiatLedgerEntry[],
): Promise<string[]> {
  await lockFiatWallets(tx, entries);
  const ids: string[] = [];

  for (const entry of entries) {
    if (
      !entry.amount.isPositive() ||
      entry.amount.isZero() ||
      entry.amount.decimalPlaces() > 2
    ) {
      throw new Error(`Invalid ledger amount for ${entry.reference}`);
    }

    const latest = await latestEntry(tx, entry.userId, entry.currency);
    const before = latest?.afterBalance ?? new Prisma.Decimal(0);
    const after =
      entry.direction === 'credit'
        ? before.plus(entry.amount)
        : before.minus(entry.amount);

    if (after.isNegative()) {
      throw new BadRequestException('Insufficient wallet balance');
    }

    const { id } = await tx.fiatBalanceHistory.create({
      select: { id: true },
      data: {
        userId: entry.userId,
        currency: entry.currency,
        sequence: (latest?.sequence ?? 0) + 1,
        decimals: 2,
        amount: entry.amount,
        rawAmount: entry.amount,
        beforeBalance: before,
        afterBalance: after,
        transactionSource: entry.source,
        transactionId: entry.transactionId,
        transactionGroupId: entry.transactionGroupId,
        description: entry.description,
        metaData: {
          transactionId: entry.transactionId,
          transactionGroupId: entry.reference,
          ...(entry.reason ? { reason: entry.reason } : {}),
        },
      },
    });
    ids.push(id);
  }
  return ids;
}

/**
 * Holds each wallet until the transaction ends. An advisory lock also covers a wallet that has no rows yet. Locks are
 * always taken in sorted order, so two customers paying each other at the same moment cannot deadlock.
 */
export async function lockFiatWallets(
  tx: Prisma.TransactionClient,
  wallets: Pick<FiatLedgerEntry, 'userId' | 'currency'>[],
): Promise<void> {
  const keys = new Set(
    wallets.map(({ userId, currency }) => `fiat-wallet:${userId}:${currency}`),
  );
  for (const key of [...keys].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }
}
