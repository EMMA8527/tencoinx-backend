import { createHash } from 'crypto';
import { Logger } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import type Redis from 'ioredis';
import { redactForLog } from '../../utils/text.util';

/** The slice of ioredis this storage needs (and a test can fake). */
export type ThrottlerRedisClient = Pick<Redis, 'eval' | 'evalsha'>;

/**
 * Fixed-window counter with a block period, atomically in one script (same as Waysdrop's RedisThrottlerStorage):
 *  - while the block key lives, report blocked without counting;
 *  - otherwise INCR the window counter (PEXPIRE on the first hit);
 *  - over the limit: set the block key and reset the window, so counting restarts once the block ends.
 * Returns { totalHits, windowTtlMs, isBlocked (0|1), blockTtlMs }.
 */
export const THROTTLER_INCREMENT_LUA = `
local hitsKey = KEYS[1]
local blockKey = KEYS[2]
local ttl = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local blockDuration = tonumber(ARGV[3])

local blockTtl = redis.call('PTTL', blockKey)
if blockTtl > 0 then
  local hits = tonumber(redis.call('GET', hitsKey) or '0')
  local hitsTtl = redis.call('PTTL', hitsKey)
  if hitsTtl < 0 then hitsTtl = 0 end
  return { hits, hitsTtl, 1, blockTtl }
end

local hits = redis.call('INCR', hitsKey)
local hitsTtl = redis.call('PTTL', hitsKey)
if hitsTtl < 0 then
  redis.call('PEXPIRE', hitsKey, ttl)
  hitsTtl = ttl
end

if hits > limit then
  redis.call('SET', blockKey, '1', 'PX', blockDuration)
  redis.call('DEL', hitsKey)
  return { hits, hitsTtl, 1, blockDuration }
end

return { hits, hitsTtl, 0, 0 }
`;

const SCRIPT_SHA = createHash('sha1')
  .update(THROTTLER_INCREMENT_LUA)
  .digest('hex');

const KEY_PREFIX = 'throttle';

/**
 * Rate-limit counters shared by every instance. O(1) per request: one script call.
 *
 * Fails open to a per-process in-memory store when Redis is slow or down, so a Redis incident weakens rate limiting
 * (each instance limits on its own) instead of taking sign-in down. Money is protected elsewhere: the withdrawal limit
 * and the PIN lockout fail closed.
 */
export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private readonly fallback = new ThrottlerStorageService();
  private lastFallbackLogAt = 0;

  constructor(
    private readonly redis: ThrottlerRedisClient,
    private readonly commandTimeoutMs = 250,
  ) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const ttlMs = Math.max(1, Math.floor(ttl));
    const blockMs = Math.max(
      1,
      Math.floor(blockDuration > 0 ? blockDuration : ttl),
    );
    const base = `${KEY_PREFIX}:${throttlerName}:${key}`;
    const keys: [string, string] = [`${base}:h`, `${base}:b`];
    const args = [String(ttlMs), String(limit), String(blockMs)];

    try {
      const raw = await this.withTimeout(this.run(keys, args));
      return RedisThrottlerStorage.toRecord(raw);
    } catch (error) {
      this.logFallback(error);
      return this.fallback.increment(
        key,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      );
    }
  }

  static toRecord(raw: unknown): ThrottlerStorageRecord {
    if (!Array.isArray(raw) || raw.length < 4) {
      throw new Error('Unexpected throttler script reply');
    }
    const [hits, windowTtlMs, blocked, blockTtlMs] = raw.map((v) => Number(v));
    return {
      totalHits: Number.isFinite(hits) ? hits : 0,
      timeToExpire: Math.max(0, Math.ceil((windowTtlMs || 0) / 1000)),
      isBlocked: blocked === 1,
      timeToBlockExpire: Math.max(0, Math.ceil((blockTtlMs || 0) / 1000)),
    };
  }

  private async run(keys: [string, string], args: string[]): Promise<unknown> {
    try {
      return await this.redis.evalsha(
        SCRIPT_SHA,
        keys.length,
        ...keys,
        ...args,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('NOSCRIPT')) throw error;
      return this.redis.eval(
        THROTTLER_INCREMENT_LUA,
        keys.length,
        ...keys,
        ...args,
      );
    }
  }

  private withTimeout<T>(promise: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('throttler redis timeout')),
        this.commandTimeoutMs,
      );
      timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  private logFallback(error: unknown) {
    const now = Date.now();
    if (now - this.lastFallbackLogAt < 60_000) return;
    this.lastFallbackLogAt = now;
    this.logger.warn(
      `Redis throttler storage unavailable, using per-instance memory: ${redactForLog(error)}`,
    );
  }
}
