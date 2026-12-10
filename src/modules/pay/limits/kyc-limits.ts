import { BadRequestException } from '@nestjs/common';
import {
  KycTierRule,
  Prisma,
  TransactionStatus,
  TransactionType,
  UserProfile,
} from '@prisma/client';
import { fiatString } from '../../../utils/decimal.util';

/**
 * KYC tier limits (B38): what a customer may move out in a UTC day and a UTC month, in their wallet currency.
 *
 * What counts, by principal (the amount moved, fees excluded):
 * - fiat SEND and WITHDRAW rows of that currency;
 * - BUY_CRYPTO trades priced in that currency (a buy is paid by bank transfer to Quidax, so no wallet is debited, but it
 *   is money the customer moves through us).
 * Only rows still in flight or done count: PENDING, PROCESSING, COMPLETED. FAILED and CANCELLED (refunded or never paid
 * out) do not. Deposits and receipts never count.
 *
 * Race-free only under the wallet lock: the caller holds lockFiatWallets for (userId, currency) in the same transaction,
 * the lock every send, withdrawal and buy of that wallet takes. Two requests can then never both see the same headroom.
 */

export const LIMIT_COUNTED_STATUSES = [
  TransactionStatus.PENDING,
  TransactionStatus.PROCESSING,
  TransactionStatus.COMPLETED,
] as const satisfies readonly TransactionStatus[];

const FIAT_COUNTED_TYPES = [
  TransactionType.SEND,
  TransactionType.WITHDRAW,
] as const satisfies readonly TransactionType[];

type LimitDb = Pick<
  Prisma.TransactionClient,
  'kycTierRule' | 'fiatTransaction' | 'cryptoTradeTransaction'
>;

export type LimitProfile = Pick<
  UserProfile,
  'kycTierId' | 'fiatCurrencyConfigId' | 'countryCode'
>;

export type LimitWindows = { dayStart: Date; monthStart: Date };

/** The UTC day and month `now` falls in. Pure. */
export function utcLimitWindows(now: Date): LimitWindows {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    dayStart: new Date(Date.UTC(year, month, now.getUTCDate())),
    monthStart: new Date(Date.UTC(year, month, 1)),
  };
}

/**
 * The tier that applies: the customer's own; otherwise the lowest tier of their country config (every verified phone
 * gets level 1, so this only covers a profile assigned none). Null when the country has no tiers at all: then only the
 * per-transaction limits apply.
 */
async function resolveTier(
  db: LimitDb,
  profile: LimitProfile,
): Promise<Pick<
  KycTierRule,
  'level' | 'dailyLimitLocal' | 'monthlyLimitLocal'
> | null> {
  const select = {
    level: true,
    dailyLimitLocal: true,
    monthlyLimitLocal: true,
  } as const;
  if (profile.kycTierId) {
    const own = await db.kycTierRule.findUnique({
      where: { id: profile.kycTierId },
      select,
    });
    if (own) return own;
  }
  return db.kycTierRule.findFirst({
    where: profile.fiatCurrencyConfigId
      ? { fiatCurrencyConfigId: profile.fiatCurrencyConfigId }
      : {
          fiatCurrencyConfig: {
            countryCode: profile.countryCode,
            isActive: true,
          },
        },
    orderBy: { level: 'asc' },
    select,
  });
}

/** Sum of counted outflows since `since`. Four indexed aggregates at most per check; O(rows in the month) in Postgres. */
async function outflowSince(
  db: LimitDb,
  userId: string,
  currency: string,
  since: Date,
): Promise<Prisma.Decimal> {
  const [fiat, buys] = await Promise.all([
    db.fiatTransaction.aggregate({
      _sum: { amount: true },
      where: {
        userId,
        currency,
        type: { in: [...FIAT_COUNTED_TYPES] },
        status: { in: [...LIMIT_COUNTED_STATUSES] },
        createdAt: { gte: since },
      },
    }),
    db.cryptoTradeTransaction.aggregate({
      _sum: { fiatAmount: true },
      where: {
        userId,
        fiatCurrency: { equals: currency, mode: 'insensitive' },
        type: TransactionType.BUY_CRYPTO,
        status: { in: [...LIMIT_COUNTED_STATUSES] },
        createdAt: { gte: since },
      },
    }),
  ]);
  return (fiat._sum.amount ?? new Prisma.Decimal(0)).plus(
    buys._sum.fiatAmount ?? 0,
  );
}

/**
 * Refuses `amount` when it would take the customer past their daily or monthly limit. Exact Decimal arithmetic; a null
 * limit means no limit for that period. Call inside the transaction that records the movement, after lockFiatWallets.
 */
export async function assertWithinKycLimits(
  db: LimitDb,
  input: {
    userId: string;
    profile: LimitProfile;
    currency: string;
    amount: Prisma.Decimal;
    now?: Date;
  },
): Promise<void> {
  const tier = await resolveTier(db, input.profile);
  if (!tier || (!tier.dailyLimitLocal && !tier.monthlyLimitLocal)) return;

  const { dayStart, monthStart } = utcLimitWindows(input.now ?? new Date());
  const periods = [
    { label: 'daily', limit: tier.dailyLimitLocal, since: dayStart },
    { label: 'monthly', limit: tier.monthlyLimitLocal, since: monthStart },
  ] as const;

  for (const { label, limit, since } of periods) {
    if (!limit) continue;
    const used = await outflowSince(db, input.userId, input.currency, since);
    if (used.plus(input.amount).greaterThan(limit)) {
      const left = Prisma.Decimal.max(limit.minus(used), 0);
      throw new BadRequestException(
        `This exceeds your ${label} limit of ${fiatString(limit)} ${input.currency}. You can move up to ${fiatString(left)} ${input.currency} more this ${label === 'daily' ? 'day' : 'month'}. Verify your identity to raise it.`,
      );
    }
  }
}
