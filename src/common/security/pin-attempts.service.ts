import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { PrismaService } from '../../prisma/prisma.service';
import { REDIS_CLIENT } from '../../redis/redis.constants';
import { verifySecret } from '../../utils/crypto.util';
import { redactForLog } from '../../utils/text.util';

/** Wrong PINs allowed in one short window before the PIN is locked for the rest of it. */
export const PIN_MAX_FAILURES = 5;
export const PIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;

/**
 * Wrong PINs at /auth/signin/pin within PIN_SIGNIN_DAY_WINDOW_MS that hard-lock PIN sign-in until the customer signs in
 * with password + email code, or resets the PIN.
 *
 * Why 10. The short lockout alone allows 5 guesses per 15 minutes, about 480 a day: a 4-digit PIN falls in about three
 * weeks. With the hard lock an attacker who knows only the userId gets at most 10 guesses (0.1% of the space) per
 * unlock, and every unlock needs the customer's password and inbox. A customer who mistypes rarely gets near 10 in a
 * day, and the short lock already stops them at 5 for 15 minutes first.
 */
export const PIN_SIGNIN_HARD_LOCK_FAILURES = 10;
export const PIN_SIGNIN_DAY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** A check that never finished (crash) stops counting as in flight after this. */
const IN_FLIGHT_TTL_MS = 30_000;

function maxConcurrentChecks(): number {
  const value = Number.parseInt(
    process.env.PIN_MAX_CONCURRENT_CHECKS ?? '',
    10,
  );
  return Number.isSafeInteger(value) && value > 0 ? value : 3;
}

/**
 * Reserves one PIN check. Refuses while the short window is locked, while the day counter has reached its limit (when one
 * is kept), or while too many checks for this customer are already running. Without the in-flight count, a burst of
 * parallel wrong guesses would all be checked before the first failure is counted.
 * KEYS: fail, inflight, day. ARGV: maxFailures, maxInFlight, inFlightTtlMs, maxDayFailures (0: no day limit).
 * Returns { ok (1|0), reason (0 ok | 1 locked | 2 busy | 3 day limit), lockTtlMs }.
 */
const RESERVE_LUA = `
local failures = tonumber(redis.call('GET', KEYS[1]) or '0')
if failures >= tonumber(ARGV[1]) then
  return { 0, 1, redis.call('PTTL', KEYS[1]) }
end
local maxDay = tonumber(ARGV[4])
if maxDay > 0 and tonumber(redis.call('GET', KEYS[3]) or '0') >= maxDay then
  return { 0, 3, redis.call('PTTL', KEYS[3]) }
end
local inFlight = tonumber(redis.call('GET', KEYS[2]) or '0')
if inFlight >= tonumber(ARGV[2]) then
  return { 0, 2, 0 }
end
redis.call('INCR', KEYS[2])
redis.call('PEXPIRE', KEYS[2], tonumber(ARGV[3]))
return { 1, 0, 0 }
`;

/**
 * Ends a reserved check: frees the in-flight slot, then on success clears the short window, on failure counts it in the
 * short window and (when kept) the day window. Success never clears the day count: a customer's own sign-ins must not
 * refill an attacker's budget. A released check changes no count at all.
 * KEYS: fail, inflight, day. ARGV: outcome (1 correct | 0 wrong | 2 released), windowMs, dayWindowMs (0: no day count).
 * Returns the day count after this check (0 when none is kept).
 */
const FINISH_LUA = `
if tonumber(redis.call('GET', KEYS[2]) or '0') > 0 then
  redis.call('DECR', KEYS[2])
end
if ARGV[1] == '2' then return 0 end
local dayWindow = tonumber(ARGV[3])
if ARGV[1] == '1' then
  redis.call('DEL', KEYS[1])
  if dayWindow > 0 then return tonumber(redis.call('GET', KEYS[3]) or '0') end
  return 0
end
if redis.call('INCR', KEYS[1]) == 1 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
end
if dayWindow > 0 then
  local day = redis.call('INCR', KEYS[3])
  if day == 1 then redis.call('PEXPIRE', KEYS[3], dayWindow) end
  return day
end
return 0
`;

/**
 * The two PIN checks, with separate counters so neither can be used against the other (B20):
 *  - `money`: the authenticated money-PIN check (UserPinGuard, PIN change). Only the signed-in customer can reach it, so
 *    only they can lock it: 5 wrong in 15 minutes locks it for the rest of the window.
 *  - `signin`: unauthenticated PIN sign-in, which needs only a userId. The same short lockout, plus a day count that
 *    hard-locks PIN sign-in in Postgres (User.pinSignInLockedAt) so the lock outlives any Redis expiry or flush.
 *
 * Unlocking the app (D-031) has no counter of its own: it spends both (verifyForUnlock).
 */
type PinCheck = 'money' | 'signin';

/** `released`: the slot is given back and no count changes. */
type PinOutcome = 'correct' | 'wrong' | 'released';
const OUTCOME_ARG: Record<PinOutcome, string> = {
  correct: '1',
  wrong: '0',
  released: '2',
};

type PinKeys = { fail: string; inFlight: string; day: string };

/** The fields of a user the sign-in check needs. */
export type PinSignInUser = {
  id: string;
  pinHash: string;
  pinSignInLockedAt: Date | null;
};

export const PIN_SIGNIN_LOCKED_MESSAGE =
  'PIN sign-in is locked after too many incorrect attempts. Sign in with your password and email code to unlock it.';

/**
 * Fails closed: if Redis is unreachable the PIN is not checked and the request is refused (503), because a PIN that can
 * be guessed without limit guards nothing. Password sign-in, behind the rate limiter, still works.
 * At most PIN_MAX_FAILURES - 1 + PIN_MAX_CONCURRENT_CHECKS guesses are checked per short window, whatever the rate.
 */
@Injectable()
export class PinAttemptService {
  private readonly logger = new Logger(PinAttemptService.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly prisma: PrismaService,
  ) {}

  /** The money-PIN check. True when `pin` matches. Throws 429 while locked or busy, 503 when it cannot be enforced. */
  async verifyForMoney(
    userId: string,
    pin: string,
    pinHash: string,
  ): Promise<boolean> {
    const keys = this.keys('money', userId);
    await this.reserve(keys, 0);
    let valid = false;
    try {
      valid = await verifySecret(pin, pinHash);
    } finally {
      await this.finish(keys, valid ? 'correct' : 'wrong', 0);
    }
    return valid;
  }

  /**
   * The PIN sign-in check. True when `pin` matches. Throws 403 while hard-locked (checked before the PIN, so a locked
   * account answers the same whatever is guessed), 429 while the short window is locked or busy, 503 without Redis.
   */
  async verifyForSignIn(user: PinSignInUser, pin: string): Promise<boolean> {
    if (user.pinSignInLockedAt) {
      throw new ForbiddenException(PIN_SIGNIN_LOCKED_MESSAGE);
    }
    const keys = this.keys('signin', user.id);
    await this.reserve(keys, PIN_SIGNIN_HARD_LOCK_FAILURES);

    let valid = false;
    let dayFailures = 0;
    try {
      valid = await verifySecret(pin, user.pinHash);
    } finally {
      dayFailures = await this.finish(
        keys,
        valid ? 'correct' : 'wrong',
        PIN_SIGNIN_DAY_WINDOW_MS,
      );
    }
    if (!valid && dayFailures >= PIN_SIGNIN_HARD_LOCK_FAILURES) {
      await this.hardLockSignIn(user.id, dayFailures);
      throw new ForbiddenException(PIN_SIGNIN_LOCKED_MESSAGE);
    }
    return valid;
  }

  /**
   * The PIN check that unlocks the app (D-031). It needs room in BOTH budgets and a wrong PIN is counted in both, so it
   * adds no guess to either: in one window unlock + money actions stay within the money lockout, unlock + PIN sign-in
   * within the sign-in one, and unlock + PIN sign-in within the 10 a day that hard-lock both. A correct PIN clears
   * neither count: a customer unlocks many times a day, and each would hand a fresh budget to whoever is guessing.
   *
   * Sign-in failures still never reach the money check (B20): they need only a userId. They can therefore refuse an
   * unlock, as they already refuse the PIN sign-in it replaces; password + email code gets the customer in.
   * Throws as verifyForSignIn does.
   */
  async verifyForUnlock(user: PinSignInUser, pin: string): Promise<boolean> {
    if (user.pinSignInLockedAt) {
      throw new ForbiddenException(PIN_SIGNIN_LOCKED_MESSAGE);
    }
    const signIn = this.keys('signin', user.id);
    const money = this.keys('money', user.id);
    await this.reserve(signIn, PIN_SIGNIN_HARD_LOCK_FAILURES);
    try {
      await this.reserve(money, 0);
    } catch (refusal) {
      await this.finish(signIn, 'released', 0);
      throw refusal;
    }

    let valid = false;
    let dayFailures = 0;
    try {
      valid = await verifySecret(pin, user.pinHash);
    } finally {
      const outcome = valid ? 'released' : 'wrong';
      [dayFailures] = await Promise.all([
        this.finish(signIn, outcome, PIN_SIGNIN_DAY_WINDOW_MS),
        this.finish(money, outcome, 0),
      ]);
    }
    if (!valid && dayFailures >= PIN_SIGNIN_HARD_LOCK_FAILURES) {
      await this.hardLockSignIn(user.id, dayFailures);
      throw new ForbiddenException(PIN_SIGNIN_LOCKED_MESSAGE);
    }
    return valid;
  }

  /**
   * After a password + email-code sign-in: lifts the PIN sign-in hard lock and clears its counters. The Postgres lock is
   * cleared first; a Redis failure is logged, and the day key then expires on its own.
   */
  async clearSignInLock(userId: string): Promise<void> {
    await this.prisma.user.updateMany({
      where: { id: userId, pinSignInLockedAt: { not: null } },
      data: { pinSignInLockedAt: null },
    });
    await this.deleteKeys(this.keys('signin', userId), 'sign-in');
  }

  /**
   * After a PIN reset (the Postgres lock is cleared in the reset's own transaction): both checks start fresh.
   */
  async clearAllCounters(userId: string): Promise<void> {
    await this.deleteKeys(this.keys('signin', userId), 'sign-in');
    await this.deleteKeys(this.keys('money', userId), 'money');
  }

  private keys(check: PinCheck, userId: string): PinKeys {
    return {
      fail: `pin:${check}:fail:${userId}`,
      inFlight: `pin:${check}:inflight:${userId}`,
      day: `pin:${check}:day:${userId}`,
    };
  }

  private async hardLockSignIn(
    userId: string,
    dayFailures: number,
  ): Promise<void> {
    const { count } = await this.prisma.user.updateMany({
      where: { id: userId, pinSignInLockedAt: null },
      data: { pinSignInLockedAt: new Date() },
    });
    if (count === 1) {
      this.logger.warn(
        `PIN sign-in hard-locked for user ${userId} after ${dayFailures} wrong PINs in 24h`,
      );
    }
  }

  private async reserve(keys: PinKeys, maxDayFailures: number): Promise<void> {
    let reply: unknown;
    try {
      reply = await this.redis.eval(
        RESERVE_LUA,
        3,
        keys.fail,
        keys.inFlight,
        keys.day,
        String(PIN_MAX_FAILURES),
        String(maxConcurrentChecks()),
        String(IN_FLIGHT_TTL_MS),
        String(maxDayFailures),
      );
    } catch (error) {
      this.logger.error(
        `PIN lockout unavailable, refusing the PIN check: ${redactForLog(error)}`,
      );
      throw new ServiceUnavailableException(
        'PIN checks are temporarily unavailable. Please try again in a few minutes.',
      );
    }

    const [ok, reason, lockTtlMs] = Array.isArray(reply)
      ? reply.map(Number)
      : [0, 2, 0];
    if (ok === 1) return;
    if (reason === 3) throw new ForbiddenException(PIN_SIGNIN_LOCKED_MESSAGE);
    if (reason === 1) {
      const minutes = Math.max(1, Math.ceil(lockTtlMs / 60_000));
      throw new HttpException(
        `Too many incorrect PIN attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    throw new HttpException(
      'Please wait for your previous request to finish.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /** Returns the day count (0 when none is kept, or when Redis could not record the result). */
  private async finish(
    keys: PinKeys,
    outcome: PinOutcome,
    dayWindowMs: number,
  ): Promise<number> {
    try {
      const day = await this.redis.eval(
        FINISH_LUA,
        3,
        keys.fail,
        keys.inFlight,
        keys.day,
        OUTCOME_ARG[outcome],
        String(PIN_FAILURE_WINDOW_MS),
        String(dayWindowMs),
      );
      return Number(day) || 0;
    } catch (error) {
      // The in-flight slot then expires on its own; a lost failure count is logged so it is visible.
      this.logger.error(
        `Could not record the PIN check result: ${redactForLog(error)}`,
      );
      return 0;
    }
  }

  private async deleteKeys(keys: PinKeys, label: string): Promise<void> {
    try {
      await this.redis.del(keys.fail, keys.day);
    } catch (error) {
      this.logger.error(
        `Could not clear the ${label} PIN counters: ${redactForLog(error)}`,
      );
    }
  }
}
