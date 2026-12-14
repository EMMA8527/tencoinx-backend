import { applyDecorators, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Throttle, type ThrottlerGetTrackerFunction } from '@nestjs/throttler';
import { createHash } from 'crypto';
import { normalizeIp } from '@nestjs/throttler/dist/ip';
import { throttleConfig } from '../../config/env.config';
import { adminClientOf } from '../admin/admin-client';
import { e164Digits, normalizePhoneNumber } from '../../utils/phone.util';

/** Marks a route for the per-identity ('identity') throttler. */
export const IDENTITY_THROTTLE_METADATA = 'tencoinx:identity-throttle';

/** Marks a route for the per-destination ('destination') throttler: code sends, counted by where the code goes. */
export const DESTINATION_THROTTLE_METADATA = 'tencoinx:destination-throttle';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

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

/**
 * req.ip, which honours the TRUST_PROXY setting (app.setup.ts); never a raw X-Forwarded-For a client can forge. For the
 * admin API, the address the admin's server vouched for: req.ip is that server's own, one bucket for every admin.
 */
export function clientIp(req: RequestLike): string {
  const admin = adminClientOf(req);
  if (admin) return admin.ipAddress ? normalizeIp(admin.ipAddress) : 'unknown';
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

/**
 * Where a code is sent, for routes whose body names the destination itself rather than the account (the phone number a
 * verification SMS goes to). Only the named field is read, so a client cannot dodge the budget by adding another one.
 */
export type DestinationField = 'phoneNumber';

function destinationIdentity(
  req: RequestLike,
  source: IdentitySource,
  field: DestinationField | undefined,
): string | null {
  if (field) {
    const value =
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)[field]
        : undefined;
    // L5, B28.2 N1: keyed on the stored form (e164Digits, which drops a trunk 0 after every served calling code), so
    // "+254 0712...", "254712..." share one budget; a local "0803..." (refused by the DTO, but counted first) falls back
    // to the Nigerian reading it always had.
    const phone =
      typeof value === 'string'
        ? (e164Digits(value) ?? normalizePhoneNumber(value))
        : '';
    if (phone) return `phone:${sha256(phone)}`;
  }
  return requestIdentity(req, source);
}

/**
 * B61: the destination alone, whatever the address or session. However many IPs (or sessions) ask, one inbox or phone
 * gets at most this many codes, which bounds both SMS cost and harassment.
 */
function destinationTracker(
  source: IdentitySource,
  field: DestinationField | undefined,
): ThrottlerGetTrackerFunction {
  return (req: RequestLike) =>
    destinationIdentity(req, source, field) ?? `ip:${clientIp(req)}`;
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
 * address trying many accounts. `destination`, when set, is a second budget keyed on where the code goes only.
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
    /**
     * B61: 10 codes an hour to one destination, from any number of addresses. The cost: anyone who knows a customer's
     * email can use up this budget on forgot-password for an hour. The last code sent still reached the customer's
     * inbox and stays valid, because no newer code replaces it.
     */
    destination: { limit: 10, ttl: HOUR, blockDuration: HOUR },
  },
  /**
   * Checks a one-time code. Identity only, so guesses spread over many addresses share one budget; each code also dies
   * after OTP_MAX_ATTEMPTS misses (otp.service.ts).
   */
  otpVerify: {
    identity: { limit: 10, ttl: 15 * MINUTE, blockDuration: 15 * MINUTE },
    scope: 'identity-only',
  },
  /**
   * D-019: profile edits that change who the customer appears to be (name before verification, the one username
   * change). Per session and IP, so a stolen session cannot churn names or probe usernames quickly.
   */
  profileEdit: {
    identity: { limit: 10, ttl: 15 * MINUTE, blockDuration: 15 * MINUTE },
    scope: 'identity-and-ip',
  },
  /**
   * B28.2 N3: looking another member up (POST /pay/send/find-recipient). Each answer can show a masked verified name, so
   * a session cannot walk the directory: 30 lookups per 15 minutes, keyed on the session alone (identity only), so
   * rotating addresses does not help. A send needs one or two lookups. Sessions, not users: the throttler runs before
   * AuthGuard, so it cannot see who the session belongs to. B196 (B28.3): the per-user budget is a second counter after
   * AuthGuard (UserRateLimit('recipientLookup'), 60 an hour), so new sessions do not stretch it.
   */
  recipientLookup: {
    identity: { limit: 30, ttl: 15 * MINUTE, blockDuration: 15 * MINUTE },
    scope: 'identity-only',
  },
  /** Asking a mobile money operator again puts a prompt on somebody's phone. The hourly bound per customer is in the service. */
  mobileMoneyCharge: {
    identity: { limit: 10, ttl: 15 * MINUTE, blockDuration: 15 * MINUTE },
    scope: 'identity-only',
  },
  /** Checks the PIN outside a money action: PIN sign-in, PIN change. Both also have their own lockout (pin-attempts). */
  pin: {
    identity: { limit: 10, ttl: 15 * MINUTE, blockDuration: 15 * MINUTE },
    scope: 'identity-only',
  },
} satisfies Record<
  string,
  { identity: Limit; scope: Scope; destination?: Limit }
>;

export type AuthThrottlePreset = keyof typeof AUTH_THROTTLE_PRESETS;

/**
 * Applies the preset's budget to a route. `source` must be `session` on routes behind AuthGuard (see IdentitySource).
 * `destinationField` names the body field that holds where the code goes, when that is not the account itself.
 */
export function AuthThrottle(
  preset: AuthThrottlePreset,
  source: IdentitySource = 'body',
  destinationField?: DestinationField,
) {
  const config: { identity: Limit; scope: Scope; destination?: Limit } =
    AUTH_THROTTLE_PRESETS[preset];
  const getTracker =
    config.scope === 'identity-only'
      ? identityOnlyTracker(source)
      : identityAndIpTracker(source);
  const destination = config.destination;
  return applyDecorators(
    SetMetadata(IDENTITY_THROTTLE_METADATA, true),
    SetMetadata(DESTINATION_THROTTLE_METADATA, Boolean(destination)),
    Throttle({
      default: {
        limit: () => throttleConfig().authPerIpPerMinute,
        ttl: MINUTE,
      },
      identity: { ...config.identity, getTracker },
      ...(destination
        ? {
            destination: {
              ...destination,
              getTracker: destinationTracker(source, destinationField),
            },
          }
        : {}),
    }),
  );
}

/** The `identity` throttler's own tracker, used only if a route is marked without a preset (never, today). */
export const defaultIdentityTracker = identityAndIpTracker('body');

/** The `destination` throttler's own tracker, likewise a fallback only. */
export const defaultDestinationTracker = destinationTracker('body', undefined);

export function hasDestinationThrottle(context: ExecutionContext): boolean {
  if (context.getType() !== 'http') return false;
  return Boolean(
    Reflect.getMetadata(DESTINATION_THROTTLE_METADATA, context.getHandler()),
  );
}

export function hasIdentityThrottle(context: ExecutionContext): boolean {
  if (context.getType() !== 'http') return false;
  const handler = context.getHandler();
  const klass = context.getClass();
  return Boolean(
    Reflect.getMetadata(IDENTITY_THROTTLE_METADATA, handler) ??
    Reflect.getMetadata(IDENTITY_THROTTLE_METADATA, klass),
  );
}
