import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { AdminActor } from '../access/admin-access';
import { holds, type Permission } from '../access/permissions';
import { AdminKycService } from '../kyc/admin-kyc.service';
import { AdminProposals } from '../proposals/admin-proposals.service';
import { MAY_SEE_SOME } from '../proposals/proposal-kinds';
import { AdminReviewsService } from '../reviews/admin-reviews.service';
import { AdminTransactionsService } from '../transactions/admin-transactions.service';

/** Days are those of Lagos, where the company works. */
const ZONE = Prisma.sql`'Africa/Lagos'`;
const DAYS = 14;
const PENDING_TOO_LONG = Prisma.sql`interval '1 hour'`;

/** The first page: what needs somebody, and how the days go. What an admin may not see is null. Reads only. */
@Injectable()
export class AdminDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reviews: AdminReviewsService,
    private readonly kyc: AdminKycService,
    private readonly proposals: AdminProposals,
    private readonly transactions: AdminTransactionsService,
  ) {}

  async read({ permissions }: AdminActor) {
    const can = (permission: Permission) => holds(permissions, permission);
    const [clock] = await this.prisma.$queryRaw<{ now: Date; today: Date }[]>`
      SELECT now(), date_trunc('day', now(), ${ZONE}) AS today`;
    const seesMoney = can('transactions:view');
    const seesCustomers = can('customers:view');
    const seesReviews = can('reviews:view');
    const seesKyc = can('kyc:view');
    const seesProposals = MAY_SEE_SOME.some(can);

    const [reviews, kyc, openProposals, pendingOver1h, customers, today, days] =
      await Promise.all([
        seesReviews ? this.reviews.summary() : null,
        seesKyc ? this.kyc.summary() : null,
        seesProposals ? this.proposals.countOpen(permissions) : null,
        seesMoney ? this.pendingTooLong() : null,
        seesCustomers ? this.customers() : null,
        seesMoney
          ? this.transactions.totals({ from: clock.today, before: clock.now })
          : null,
        seesMoney || seesCustomers ? this.days() : null,
      ]);
    const oldest = reviews
      ?.flatMap(({ oldestAt }) => oldestAt ?? [])
      .sort()
      .at(0);
    return {
      attention:
        seesReviews || seesKyc || seesProposals || seesMoney
          ? {
              reviews: reviews
                ? reviews.reduce((sum, { count }) => sum + count, 0)
                : null,
              oldestReviewAt: oldest ?? null,
              kycReviews: kyc?.review ?? null,
              openProposals,
              pendingOver1h,
            }
          : null,
      customers,
      today:
        today?.map(({ kind, currency, count, total, failed }) => ({
          kind,
          currency,
          count,
          total,
          failed,
        })) ?? null,
      days:
        days?.map((day) => ({
          day: day.day,
          newCustomers: seesCustomers ? day.newCustomers : null,
          completed: seesMoney ? day.completed : null,
          failed: seesMoney ? day.failed : null,
        })) ?? null,
      asOf: clock.now.toISOString(),
    };
  }

  /** Everything that has been open for more than an hour, set aside or not. Indexes (status, created_at) and (type, status). */
  private async pendingTooLong(): Promise<number> {
    const [{ count }] = await this.prisma.$queryRaw<{ count: number }[]>`
      SELECT (
        (SELECT count(*) FROM fiat_transactions WHERE status IN ('PENDING', 'PROCESSING')
          AND created_at < now() - ${PENDING_TOO_LONG})
        + (SELECT count(*) FROM crypto_transactions WHERE type IN ('WITHDRAW', 'DEPOSIT') AND status = 'pending'
          AND created_at < now() - ${PENDING_TOO_LONG})
        + (SELECT count(*) FROM crypto_trade_transactions WHERE status IN ('PENDING', 'PROCESSING')
          AND created_at < now() - ${PENDING_TOO_LONG})
      )::int AS count`;
    return count;
  }

  /** Closed accounts are not counted. One pass over the customers. */
  private async customers() {
    const [counts] = await this.prisma.$queryRaw<
      {
        total: number;
        newToday: number;
        newThisWeek: number;
        verified: number;
      }[]
    >`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE u.created_at >= date_trunc('day', now(), ${ZONE}))::int AS "newToday",
        count(*) FILTER (WHERE u.created_at >= date_trunc('week', now(), ${ZONE}))::int AS "newThisWeek",
        count(*) FILTER (WHERE p.identity_verified)::int AS verified
      FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.deleted_at IS NULL`;
    return counts;
  }

  /** The last 14 days, today last, a day without anything included. By when each was created, over created_at indexes. */
  private days() {
    return this.prisma.$queryRaw<
      {
        day: string;
        newCustomers: number;
        completed: number;
        failed: number;
      }[]
    >`
      WITH days AS (
        SELECT (now() AT TIME ZONE ${ZONE})::date - back AS day FROM generate_series(0, ${DAYS - 1}::int) back),
      start AS (SELECT min(day)::timestamp AT TIME ZONE ${ZONE} AS at FROM days),
      customers AS (
        SELECT (created_at AT TIME ZONE ${ZONE})::date AS day, count(*)::int AS new FROM users
        WHERE created_at >= (SELECT at FROM start) GROUP BY 1),
      moves AS (
        SELECT day, count(*) FILTER (WHERE done)::int AS completed, count(*) FILTER (WHERE failed)::int AS failed
        FROM (
          SELECT (created_at AT TIME ZONE ${ZONE})::date AS day, status = 'COMPLETED' AS done,
            status IN ('FAILED', 'CANCELLED') AS failed
          FROM fiat_transactions WHERE created_at >= (SELECT at FROM start)
          UNION ALL
          SELECT (created_at AT TIME ZONE ${ZONE})::date, status = 'success', status = 'failed'
          FROM crypto_transactions WHERE created_at >= (SELECT at FROM start)
          UNION ALL
          SELECT (created_at AT TIME ZONE ${ZONE})::date, status = 'COMPLETED', status IN ('FAILED', 'CANCELLED')
          FROM crypto_trade_transactions WHERE created_at >= (SELECT at FROM start)
        ) every GROUP BY day)
      SELECT to_char(days.day, 'YYYY-MM-DD') AS day, coalesce(customers.new, 0) AS "newCustomers",
        coalesce(moves.completed, 0) AS completed, coalesce(moves.failed, 0) AS failed
      FROM days LEFT JOIN customers USING (day) LEFT JOIN moves USING (day) ORDER BY days.day`;
  }
}
