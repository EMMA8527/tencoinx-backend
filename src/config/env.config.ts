/**
 * Typed reads of the environment for the Redis, queue, throttling, push and reconciliation settings.
 * Each reader runs at call time, so a value set before the app module is built (tests, scripts) is honoured.
 */

function positiveIntFromEnv(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeIntFromEnv(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function flagFromEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return raw === '1' || raw === 'true' || raw === 'yes';
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Shared Redis for Bull, rate limits and locks. Required: withdrawals refuse to run without it. */
export function redisConfig() {
  const url = process.env.REDIS_URL?.trim();
  if (!url) {
    throw new Error(
      'REDIS_URL is not set. Bull queues, rate limits and withdrawal limits need Redis.',
    );
  }
  return {
    url,
    /** Every key this app writes outside Bull starts with this, so one Redis can serve several apps or a test run. */
    keyPrefix: process.env.REDIS_KEY_PREFIX?.trim() || 'tcx:',
  };
}

export function queueConfig() {
  return {
    /** Web-only replicas set QUEUE_PROCESSORS_ENABLED=0: they still enqueue, and another instance processes. */
    processorsEnabled: flagFromEnv('QUEUE_PROCESSORS_ENABLED', true),
    /** Bull's first retry delay; later ones grow exponentially (see queue.module.ts). */
    backoffDelayMs: positiveIntFromEnv('QUEUE_BACKOFF_MS', 5_000),
  };
}

export function throttleConfig() {
  return {
    /** Requests per minute per client IP across the API. Sized for a busy app session, not for scripts. */
    defaultPerMinute: positiveIntFromEnv('THROTTLE_DEFAULT_PER_MINUTE', 300),
    /** Requests per minute per client IP on each sign-in, code and PIN route, whichever account they name. */
    authPerIpPerMinute: positiveIntFromEnv(
      'THROTTLE_AUTH_PER_IP_PER_MINUTE',
      30,
    ),
  };
}

/**
 * Express `trust proxy`: how many proxies in front of the app may set X-Forwarded-For. 0 trusts none, so req.ip is the
 * socket address. Behind a load balancer this must be set, or every customer shares one rate-limit bucket.
 */
export function trustProxyHops(): number {
  return nonNegativeIntFromEnv('TRUST_PROXY', 0);
}

export type FirebaseCredentials = {
  projectId: string;
  clientEmail: string;
  privateKey: string;
};

/** Null when any of the three is missing: push is then disabled and in-app notifications still work. */
export function firebaseCredentials(): FirebaseCredentials | null {
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  // Env files usually hold the PEM on one line with literal "\n".
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.trim().replace(
    /\\n/g,
    '\n',
  );
  if (!projectId || !clientEmail || !privateKey) return null;
  return { projectId, clientEmail, privateKey };
}

/**
 * The shortest age at which "the provider has no record" may be taken as final. Below a day a slow or retrying provider
 * (Flutterwave: 3 retries 30 minutes apart; OpenXSwitch: up to 12 hours) could still be mistaken for a request that never
 * arrived, so a smaller RECONCILE_NOT_FOUND_AFTER_HOURS is raised to this.
 */
export const RECONCILE_MIN_NOT_FOUND_AFTER_HOURS = 24;

export function reconcileConfig() {
  return {
    /** How often the reconciliation job runs. */
    intervalMs: positiveIntFromEnv('RECONCILE_INTERVAL_MINUTES', 5) * MINUTE_MS,
    /** A withdrawal is only looked at once it has been open this long; younger ones still expect their webhook. */
    staleAfterMs: positiveIntFromEnv('RECONCILE_STALE_MINUTES', 15) * MINUTE_MS,
    /** How old a withdrawal must be before "the provider has no record of it" is acted on. Never under 24 hours. */
    notFoundAfterMs:
      Math.max(
        RECONCILE_MIN_NOT_FOUND_AFTER_HOURS,
        positiveIntFromEnv('RECONCILE_NOT_FOUND_AFTER_HOURS', 24),
      ) * HOUR_MS,
    /**
     * Whether a bank payout Flutterwave has no record of is refunded. OFF by default: it rests on Flutterwave behaviour we
     * have not confirmed in the sandbox (the reference filter, its default date window, B25/B48). While off, such rows
     * are flagged for a person instead.
     */
    refundOnNotFound: flagFromEnv('RECONCILE_REFUND_ON_NOT_FOUND', false),
    /** Rows read per page; each page is one indexed query. */
    batchSize: Math.min(positiveIntFromEnv('RECONCILE_BATCH_SIZE', 50), 500),
    /** Upper bound on rows looked at in one run, so a backlog cannot keep one run going for hours. */
    maxRowsPerRun: positiveIntFromEnv('RECONCILE_MAX_ROWS_PER_RUN', 500),
    /** After an inconclusive look, the next one waits base x 2^(attempts - 1), capped at backoffMaxMs. */
    backoffBaseMs:
      positiveIntFromEnv('RECONCILE_BACKOFF_BASE_MINUTES', 5) * MINUTE_MS,
    backoffMaxMs:
      positiveIntFromEnv('RECONCILE_BACKOFF_MAX_HOURS', 6) * HOUR_MS,
  };
}

/**
 * KYC tier limits (B38). A Quidax buy is paid by the customer's own bank transfer to a single-use account. Quidax
 * documents no expiry for that account (only a `buy_transaction.account_expired` webhook, which we do not receive yet),
 * and nothing moves our buy rows out of PENDING, so an unpaid buy would otherwise hold limit headroom for the rest of the
 * day and month (M2). A PENDING buy counts only this long after it was placed.
 */
export function limitsConfig() {
  return {
    buyPendingCountsMs:
      positiveIntFromEnv('BUY_PENDING_COUNTS_MINUTES', 60) * MINUTE_MS,
  };
}
