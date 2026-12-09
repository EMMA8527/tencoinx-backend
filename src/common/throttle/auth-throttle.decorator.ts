import { applyDecorators, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Throttle, type ThrottlerGetTrackerFunction } from '@nestjs/throttler';
import { createHash } from 'crypto';
import { normalizeIp } from '@nestjs/throttler/dist/ip';
import { throttleConfig } from '../../config/env.config';

/** Marks a route for the per-identity ('identity') throttler. */
export const IDENTITY_THROTTLE_METADATA = 'tencoinx:identity-throttle';

const MINUTE = 60_000;

/** Body fields that name the account a sign-in or recovery request is about. */
const IDENTITY_FIELDS = ['email', 'userId'] as const;

/**
 * Where a route's identity comes from:
 *  - `body`: unauthenticated routes (sign-in, recovery), where the body names the account.
 *  - `session`: authenticated routes. The body is ignored, because there it is the caller's to choose: a signed-in caller
 *    could otherwise send a new `email` with each guess and get a fresh budget every time.
 */
export type IdentitySource = 'body' | 'session';

type RequestLike = {
  ip?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
};

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/** req.ip, which honours the TRUST_PROXY setting (app.setup.ts); never a raw X-Forwarded-For a client can forge. */
export function clientIp(req: RequestLike): string {
  return req.ip ? normalizeIp(req.ip) : 'unknown';
}

function bodyIdentity(req: RequestLike): string | null {
  const body =
    req.body && typeof req.body === 'object'
      ? (req.body as Record<string, unknown>)
      : {};
  for (const field of IDENTITY_FIELDS) {
    const value = body[field];
    if (typeof value === 'string' && value.trim()) {
      return `acct:${sha256(value.trim().toLowerCase())}`;
    }
  }
  return null;
}

/**
 * The bearer session, hashed. A made-up token gets its own bucket, but AuthGuard refuses it before any code or PIN is
 * checked, so it guesses nothing.
 */
function sessionIdentity(req: RequestLike): string | null {
  const auth = req.headers?.authorization;
  if (typeof auth === 'string' && /^Bearer\s+\S+/i.test(auth)) {
    return `session:${sha256(auth.replace(/^Bearer\s+/i, '').trim())}`;
  }
  return null;
}

/** Who the request is about, hashed so no email, id or token is stored in Redis in clear; null when nothing names one. */
export function requestIdentity(
  req: RequestLike,
  source: IdentitySource,
): string | null {
  return source === 'session' ? sessionIdentity(req) : bodyIdentity(req);
}

/** Identity plus client IP: one source cannot grind one account, and people behind one carrier IP do not share a budget. */
function identityAndIpTracker(
  source: IdentitySource,
): ThrottlerGetTrackerFunction {
  return (req: RequestLike) => {
    const identity = requestIdentity(req, source);
    const ip = clientIp(req);
    return identity ? `${identity}:ip:${ip}` : `ip:${ip}`;
  };
}

/**
 * Identity alone, for guessable secrets (a 4-digit PIN, a 6-digit code): the budget must hold however many addresses
 * the guesses come from. The cost is that someone can use up a customer's budget on that route for a while.
 */
function identityOnlyTracker(
  source: IdentitySource,
): ThrottlerGetTrackerFunction {
  return (req: RequestLike) =>
    requestIdentity(req, source) ?? `ip:${clientIp(req)}`;
}

type Limit = { limit: number; ttl: number; blockDuration: number };
type Scope = 'identity-and-ip' | 'identity-only';

/**
 * Budgets per preset, each route with its own counter. The per-IP cap on these routes (`authPerIpPerMinute`) bounds one
 * address trying many accounts.
 */
export const AUTH_THROTTLE_PRESETS = {
  /** Password sign-in; also sends the email code. */
  login: {
    identity: { limit: 10, ttl: 15 * MINUTE, blockDuration: 15 * MINUTE },
    scope: 'identity-and-ip',
  },
  /** Sends an email or SMS code (each SMS costs money). */
  otpSend: {
    identity: { limit: 5, ttl: 15 * MINUTE, blockDuration: 15 * MINUTE },
    scope: 'identity-and-ip',
  },
  /**
   * Checks a one-time code. Identity only, so guesses spread over many addresses share one budget; each code also dies
   * after OTP_MAX_ATTEMPTS misses (otp.service.ts).
   */
  otpVerify: {
    identity: { limit: 10, ttl: 15 * MINUTE, blockDuration: 15 * MINUTE },
    scope: 'identity-only',
  },
  /** Checks the PIN outside a money action: PIN sign-in, PIN change. Both also have their own lockout (pin-attempts). */
  pin: {
    identity: { limit: 10, ttl: 15 * MINUTE, blockDuration: 15 * MINUTE },
    scope: 'identity-only',
  },
} satisfies Record<string, { identity: Limit; scope: Scope }>;

export type AuthThrottlePreset = keyof typeof AUTH_THROTTLE_PRESETS;

/**
 * Applies the preset's budget to a route. `source` must be `session` on routes behind AuthGuard (see IdentitySource).
 */
export function AuthThrottle(
  preset: AuthThrottlePreset,
  source: IdentitySource = 'body',
) {
  const { identity, scope } = AUTH_THROTTLE_PRESETS[preset];
  const getTracker =
    scope === 'identity-only'
      ? identityOnlyTracker(source)
      : identityAndIpTracker(source);
  return applyDecorators(
    SetMetadata(IDENTITY_THROTTLE_METADATA, true),
    Throttle({
      default: {
        limit: () => throttleConfig().authPerIpPerMinute,
        ttl: MINUTE,
      },
      identity: { ...identity, getTracker },
    }),
  );
}

/** The `identity` throttler's own tracker, used only if a route is marked without a preset (never, today). */
export const defaultIdentityTracker = identityAndIpTracker('body');

export function hasIdentityThrottle(context: ExecutionContext): boolean {
  if (context.getType() !== 'http') return false;
  const handler = context.getHandler();
  const klass = context.getClass();
  return Boolean(
    Reflect.getMetadata(IDENTITY_THROTTLE_METADATA, handler) ??
    Reflect.getMetadata(IDENTITY_THROTTLE_METADATA, klass),
  );
}
