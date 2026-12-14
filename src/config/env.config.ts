import { type IdentityKeys, readIdentityKeys } from '../utils/identity-crypto';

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

/** The iPhone app's bundle id, which Google needs to turn its APNs token into an FCM one; null when not set. */
export function firebaseIosBundleId(): string | null {
  return process.env.FIREBASE_IOS_BUNDLE_ID?.trim() || null;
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
    /**
     * Buys (B70) and charges (B73) still open after this many inconclusive looks go to a person. With the default backoff
     * (5 min doubling, capped at 6 h) 12 looks span about 40 hours. Withdrawals are not capped: they keep their backoff.
     */
    maxAttempts: positiveIntFromEnv('RECONCILE_MAX_ATTEMPTS', 12),
    /**
     * B79: a crypto withdrawal OpenXSwitch reports final, but with no balance line to settle it against, goes to a person
     * after this many such looks.
     */
    noBalanceMaxLooks: positiveIntFromEnv('RECONCILE_NO_BALANCE_MAX_LOOKS', 6),
  };
}

/**
 * B302: the check for crypto deposits whose webhook never came (modules/reconciliation/wallet-deposit-check.service.ts).
 * How long it waits for a webhook, how it backs off and when it calls a person are the reconciler's (reconcileConfig).
 */
export function walletDepositCheckConfig() {
  const start = process.env.WALLET_DEPOSIT_CHECK_START?.trim();
  const startAt = start ? new Date(start) : null;
  return {
    /** Off: no company is asked and nothing moves. Turned on again, it reads everything it has not read. */
    enabled: flagFromEnv('WALLET_DEPOSIT_CHECK_ENABLED', true),
    intervalMs:
      positiveIntFromEnv('WALLET_DEPOSIT_CHECK_INTERVAL_MINUTES', 10) *
      MINUTE_MS,
    /**
     * Where the first reading of an account starts. Null: when our first wallet at that company was made, before which no
     * customer could have received anything. `invalid` is a text that is no date, or one to come.
     */
    startAt:
      startAt && !(startAt.getTime() <= Date.now())
        ? ('invalid' as const)
        : startAt,
    /** Each reading goes back this far before the last one: for clocks that differ and deposits listed late. */
    overlapMs:
      positiveIntFromEnv('WALLET_DEPOSIT_CHECK_OVERLAP_HOURS', 24) * HOUR_MS,
    /** Pages read per company and run. A reading that needs more goes on in the next run. */
    maxPagesPerRun: positiveIntFromEnv('WALLET_DEPOSIT_CHECK_MAX_PAGES', 50),
  };
}

/**
 * B325: how old a price may be and still decide a dollar limit (a crypto send or sale). Older counts as no price, and the
 * request is refused. Balances are still shown at an older price.
 */
export function limitPriceMaxAgeMs(): number {
  return positiveIntFromEnv('LIMIT_PRICE_MAX_AGE_SECONDS', 300) * 1000;
}

/**
 * YC2: which Yellow Card this process may call, `sandbox` or `production`; '' when not set, and then it calls neither. Set
 * `production` only on a server whose outgoing addresses are on Yellow Card's whitelist (yellowcard-environment.ts).
 */
export function yellowCardServerEnvironment(): string {
  return process.env.YELLOWCARD_ENVIRONMENT?.trim() ?? '';
}

/** The longest wait between syncs: two may fail before the copy is too old to trade on (CATALOG_MAX_AGE_MS, RATE_MAX_AGE_MS). */
const MAX_YELLOWCARD_SYNC_MINUTES = 20;

/** YC3: how often the Yellow Card catalog and the exchange rates are synced (queue/yellowcard.consumer.ts). */
export function yellowCardSyncConfig() {
  const every = (name: string) =>
    Math.min(positiveIntFromEnv(name, 10), MAX_YELLOWCARD_SYNC_MINUTES) *
    MINUTE_MS;
  return {
    catalogIntervalMs: every('YELLOWCARD_CATALOG_SYNC_MINUTES'),
    ratesIntervalMs: every('YELLOWCARD_RATES_SYNC_MINUTES'),
  };
}

/**
 * B44: how long the country payment config (fiat_currency_configs) is served from memory before it is read again. The
 * admin edits the table directly, so a change reaches every instance within this time.
 */
export function countryConfigCacheMs(): number {
  return positiveIntFromEnv('COUNTRY_CONFIG_CACHE_SECONDS', 30) * 1000;
}

/**
 * B92: the keys ID numbers are stored under. Required: throws, naming the setting and never its value, when one is missing or
 * malformed, so a server without them does not start.
 */
export function identityKeysFromEnv(): IdentityKeys {
  return readIdentityKeys({
    encryption: process.env.IDENTITY_ENCRYPTION_KEYS,
    hash: process.env.IDENTITY_HASH_KEY,
  });
}

const ADMIN_SERVER_KEY_MIN_BYTES = 32;

/** How many random bytes a key written in hex or base64 holds; 0 for any other text. */
function keyBytes(text: string): number {
  if (/^[0-9a-f]+$/i.test(text) && text.length % 2 === 0) {
    return text.length / 2;
  }
  return /^[A-Za-z0-9+/_-]+={0,2}$/.test(text)
    ? Buffer.from(text, 'base64').length
    : 0;
}

/** Either name says so: a server that is production by one of them is production. */
export function isProductionServer(): boolean {
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.APP_ENV === 'production'
  );
}

/**
 * D-034. The admin API (`/api/admin`). It answers only calls that carry ADMIN_SERVER_KEY, which the admin's own server holds
 * (common/admin/admin-gate.ts). Without a key nothing under it can be reached; a production server refuses to start that
 * way, unless ADMIN_API_ENABLED=0 says it is meant. A key that is too short is refused everywhere. Never quotes the value.
 */
export function adminApiConfig(): {
  serverKey: string | null;
  allowedAddresses: readonly string[];
} {
  const production = isProductionServer();
  const enabled = flagFromEnv('ADMIN_API_ENABLED', true);
  const key = process.env.ADMIN_SERVER_KEY?.trim() || null;
  if (enabled && key === null && production) {
    throw new Error(
      'ADMIN_SERVER_KEY is not set. Set it (openssl rand -base64 32), or ADMIN_API_ENABLED=0 on a server without the admin API.',
    );
  }
  if (
    enabled &&
    key !== null &&
    (keyBytes(key) < ADMIN_SERVER_KEY_MIN_BYTES || new Set(key).size < 8)
  ) {
    throw new Error(
      `ADMIN_SERVER_KEY must be at least ${ADMIN_SERVER_KEY_MIN_BYTES} random bytes in base64 or hex (openssl rand -base64 32)`,
    );
  }
  return {
    serverKey: enabled ? key : null,
    allowedAddresses: (process.env.ADMIN_ALLOWED_IPS ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  };
}

/**
 * Where the admin's own pages are, for the links in invitations and password resets: an origin, no path. Null when not set.
 * https, except on this machine: the link carries a secret.
 */
export function adminAppOrigin(): string | null {
  const text = process.env.ADMIN_APP_URL?.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('ADMIN_APP_URL is not a web address');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('ADMIN_APP_URL must start with https://');
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username) {
    throw new Error('ADMIN_APP_URL must be an origin: no path, query or login');
  }
  return url.origin;
}
