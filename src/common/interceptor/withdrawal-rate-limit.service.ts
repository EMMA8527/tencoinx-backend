import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../../redis/redis.constants';
import {
  acquireLease,
  remainingTtlMs,
  type RedisLease,
} from '../../redis/redis-lock';

export type WithdrawalKind = 'fiat' | 'crypto';

/** One withdrawal of each kind per customer in this window. */
export const WITHDRAWAL_RATE_LIMIT_WINDOW_MS = 2 * 60 * 1000;

export type WithdrawalSlotClaim =
  | { allowed: true; lease: RedisLease }
  | { allowed: false; resetAt: number };

export function withdrawalLimitKey(
  userId: string,
  kind: WithdrawalKind,
): string {
  return `withdraw-limit:${kind}:${userId}`;
}

/**
 * The 2-minute withdrawal limit (B27). The slot is claimed with one SET NX PX before the withdrawal runs, so of any number
 * of parallel requests exactly one gets it; the old read-then-write let them all through.
 *
 * Errors from Redis propagate, and the interceptor refuses the withdrawal (fail closed): a limiter that silently stops
 * limiting is worse for money than a few minutes of "try again shortly" while Redis recovers. The ledger, not this
 * limit, is what prevents overdrawing.
 */
@Injectable()
export class WithdrawalRateLimitService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async claim(
    userId: string,
    kind: WithdrawalKind,
  ): Promise<WithdrawalSlotClaim> {
    const key = withdrawalLimitKey(userId, kind);
    const lease = await acquireLease(
      this.redis,
      key,
      WITHDRAWAL_RATE_LIMIT_WINDOW_MS,
    );
    if (lease) return { allowed: true, lease };

    // The holder may expire between the SET and this read; a 0 still means "very soon".
    const remaining = await remainingTtlMs(this.redis, key);
    return { allowed: false, resetAt: Date.now() + remaining };
  }
}
