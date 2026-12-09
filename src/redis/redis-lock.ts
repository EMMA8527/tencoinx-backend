import { randomUUID } from 'crypto';
import type Redis from 'ioredis';

/** Deletes the key only while it still holds our token, so a lease that expired and was taken by another run survives. */
const RELEASE_IF_OWNER_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/** Pushes the expiry out only while the key still holds our token. Returns 1 when extended, 0 when the lease was lost. */
const EXTEND_IF_OWNER_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

export type RedisLease = {
  readonly key: string;
  readonly token: string;
  release(): Promise<void>;
  /** Resets the TTL to `ttlMs` from now. False when the lease had already expired (and may be someone else's now). */
  extend(ttlMs: number): Promise<boolean>;
};

/**
 * Takes `key` for `ttlMs` with SET NX PX: one round trip, atomic, so of many callers at once exactly one gets it.
 * Returns null when someone else holds it. The lease ends on release() or when the TTL passes, whichever is first.
 * Errors from Redis propagate: the caller decides whether that means "refuse" (money) or "carry on".
 */
export async function acquireLease(
  redis: Redis,
  key: string,
  ttlMs: number,
): Promise<RedisLease | null> {
  const token = randomUUID();
  const acquired = await redis.set(
    key,
    token,
    'PX',
    Math.max(1, Math.floor(ttlMs)),
    'NX',
  );
  if (acquired !== 'OK') return null;
  return {
    key,
    token,
    release: async () => {
      await redis.eval(RELEASE_IF_OWNER_LUA, 1, key, token);
    },
    extend: async (nextTtlMs: number) => {
      const extended = await redis.eval(
        EXTEND_IF_OWNER_LUA,
        1,
        key,
        token,
        String(Math.max(1, Math.floor(nextTtlMs))),
      );
      return Number(extended) === 1;
    },
  };
}

/** Milliseconds until `key` expires, or 0 when it does not exist or has no TTL. */
export async function remainingTtlMs(
  redis: Redis,
  key: string,
): Promise<number> {
  const ttl = await redis.pttl(key);
  return ttl > 0 ? ttl : 0;
}
