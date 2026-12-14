import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AdminLockedException } from '../shared/admin-errors';
import type { AttemptLimit } from './admin-auth.constants';

type Db = Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>;

/** How long counters are kept after their window, and how many old ones one attempt clears. */
const KEEP_DAYS = 1;
const CLEAR_AT_ONCE = 50;

/** The subject hashed: no email or address is kept in clear. */
const keyOf = (limit: AttemptLimit, subject: string) =>
  `${limit.name}:${createHash('sha256').update(subject).digest('hex').slice(0, 32)}`;

/**
 * Attempts per subject in a fixed window, counted before the attempt is made, so attempts sent at once cannot share one
 * place. A window never grows: attempts past the limit do not push its end out. O(1), one statement each, in Postgres, so
 * there is no way to sign in without being counted.
 */
@Injectable()
export class AdminLimits {
  constructor(private readonly prisma: PrismaService) {}

  /** Counts one attempt. Seconds to wait when it is over the limit, else null. */
  async count(limit: AttemptLimit, subject: string): Promise<number | null> {
    const [row] = await this.prisma.$queryRaw<
      { attempts: number; wait: number }[]
    >`
      INSERT INTO admin_attempt_windows AS w (key, attempts, ends_at)
      VALUES (${keyOf(limit, subject)}, 1, now() + ${limit.windowMs} * interval '1 millisecond')
      ON CONFLICT (key) DO UPDATE SET
        attempts = CASE WHEN w.ends_at <= now() THEN 1 ELSE LEAST(w.attempts + 1, 1000000) END,
        ends_at = CASE WHEN w.ends_at <= now() THEN excluded.ends_at ELSE w.ends_at END
      RETURNING attempts, ceil(extract(epoch FROM ends_at - now()))::int AS wait`;
    if (row.attempts === 1) await this.clearOld();
    return row.attempts > limit.attempts ? Math.max(1, row.wait) : null;
  }

  /** As count, but over the limit is a LOCKED answer. */
  async claim(limit: AttemptLimit, subject: string): Promise<void> {
    const wait = await this.count(limit, subject);
    if (wait !== null) throw new AdminLockedException(wait);
  }

  /** Takes back one attempt that was not a guess: it was right. */
  async giveBack(limit: AttemptLimit, subject: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE admin_attempt_windows SET attempts = GREATEST(attempts - 1, 0)
      WHERE key = ${keyOf(limit, subject)}`;
  }

  async clear(db: Db, limit: AttemptLimit, subject: string): Promise<void> {
    await db.$executeRaw`
      DELETE FROM admin_attempt_windows WHERE key = ${keyOf(limit, subject)}`;
  }

  private async clearOld(): Promise<void> {
    await this.prisma.$executeRaw`
      DELETE FROM admin_attempt_windows WHERE key IN (
        SELECT key FROM admin_attempt_windows
        WHERE ends_at < now() - ${KEEP_DAYS} * interval '1 day'
        LIMIT ${CLEAR_AT_ONCE} FOR UPDATE SKIP LOCKED)`;
  }
}
