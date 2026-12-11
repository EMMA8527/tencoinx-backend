import type {
  Breadcrumb,
  ErrorEvent,
  Exception,
  NodeOptions,
  RequestEventData,
} from '@sentry/nestjs';
import { maskPersonalText } from '../../utils/text.util';

/**
 * B134: what an error report may carry. Pure functions, so they can be tested without a Sentry client.
 *
 * Why: a Postgres error quotes the data it refused. A CHECK violation's `detail` is "Failing row contains (…)", the whole
 * row (phone, names, …); a unique violation's is "Key (phone)=(…) already exists"; `where` can quote values too. The pg
 * adapter puts them on the Prisma error's plain-object `cause`, which Sentry attaches to the event when error-data
 * integrations are on (extraErrorDataIntegration puts it under contexts). So every report is scrubbed before it leaves:
 * - `detail` and `where` (and query strings) are dropped wherever they appear, at any depth;
 * - personal or secret keys (phone, email, names, account numbers, BVN, NIN, PIN, password, OTP, tokens) are masked;
 * - every remaining string has emails and long digit runs masked (maskPersonalText, the rule logs use), and the Postgres
 *   value quotes ("Failing row contains (…)", "Key (…)=(…)") cut, in exception messages too;
 * - the request keeps its method, its path (no query) and a few harmless headers; the body, cookies and env are dropped;
 * - the user keeps only the id; stack frames lose their local variables.
 *
 * Status (B27): Sentry is NOT initialised in this backend (no Sentry.init, no SentryModule), so `@SentryExceptionCaptured`
 * is a no-op and nothing is sent today. Whoever turns Sentry on must spread SENTRY_PRIVACY_OPTIONS into Sentry.init.
 *
 * Cost: O(size of the event), bounded by MAX_DEPTH. Sentry normalises an event (depth 3 by default) before beforeSend, so
 * there are no cycles; the depth bound is a second guard.
 */

const REDACTED = '[redacted]';
const MAX_DEPTH = 12;

/** Postgres fields that quote row values, and query strings: dropped. Keys are compared by normaliseKey. */
const DROPPED_KEYS: ReadonlySet<string> = new Set([
  'detail',
  'where',
  'querystring',
]);

/** Keys whose values are personal data or secrets: masked. Compared by normaliseKey. */
const PERSONAL_KEYS: ReadonlySet<string> = new Set([
  'phone',
  'phonenumber',
  'email',
  'firstname',
  'middlename',
  'othername',
  'lastname',
  'fullname',
  'username',
  'accountname',
  'accountnumber',
  'bvn',
  'nin',
  'dateofbirth',
  'dob',
  'pin',
  'password',
  'otp',
  'token',
  'sessiontoken',
  'authorization',
  'cookie',
  'cookies',
  'privatekey',
  'secret',
  'secretkey',
  'apikey',
]);

/** Request headers worth keeping; every other header is dropped (auth, cookies, provider signatures, forwarded IPs). */
const KEPT_HEADERS: ReadonlySet<string> = new Set([
  'content-type',
  'content-length',
  'user-agent',
  'x-request-id',
]);

/** "phone_number", "Phone-Number" and "phoneNumber" are one key. */
function normaliseKey(key: string): string {
  return key.toLowerCase().replace(/[_\-\s]/g, '');
}

/** A URL without its query string or fragment (they can carry search terms and other personal data). */
function withoutQuery(url: string): string {
  return url.replace(/[?#].*$/s, '');
}

/**
 * A message with the Postgres value quotes cut and personal data masked. "Failing row contains (…)" keeps nothing after
 * the parenthesis opens; "Key (cols)=(values)" keeps the column names only. Values may contain ")", so both cut to the
 * end of the line rather than guessing where the quote ends.
 */
export function scrubText(text: string): string {
  return maskPersonalText(
    text
      .replace(/(Failing row contains \().*$/gm, `$1${REDACTED})`)
      .replace(/(Key \([^)]*\)=\().*$/gm, `$1${REDACTED})`),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scrubValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value))
    return value.map((item) => scrubValue(item, depth + 1));
  return isRecord(value) ? scrubRecord(value, depth + 1) : value;
}

/** A copy of `record` with the dropped keys removed, the personal ones masked and every other value scrubbed. */
export function scrubRecord(
  record: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    const normalised = normaliseKey(key);
    if (DROPPED_KEYS.has(normalised)) continue;
    if (PERSONAL_KEYS.has(normalised)) {
      out[key] = REDACTED;
    } else if (normalised === 'url' && typeof item === 'string') {
      out[key] = scrubText(withoutQuery(item));
    } else {
      out[key] = scrubValue(item, depth);
    }
  }
  return out;
}

function scrubException(exception: Exception): Exception {
  const { stacktrace } = exception;
  return {
    ...exception,
    ...(exception.value !== undefined && {
      value: scrubText(exception.value),
    }),
    ...(stacktrace?.frames && {
      stacktrace: {
        ...stacktrace,
        frames: stacktrace.frames.map((frame) => ({
          ...frame,
          vars: undefined,
        })),
      },
    }),
  };
}

function scrubRequest(request: RequestEventData): RequestEventData {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    if (KEPT_HEADERS.has(name.toLowerCase())) headers[name] = value;
  }
  return {
    ...(request.method !== undefined && { method: request.method }),
    ...(request.url !== undefined && {
      url: scrubText(withoutQuery(request.url)),
    }),
    headers,
  };
}

/** beforeSend: the event with personal data and Postgres row quotes removed (see the module comment). Never drops it. */
export function scrubSentryEvent(event: ErrorEvent): ErrorEvent {
  const { exception, extra, contexts, request, user, breadcrumbs, message } =
    event;
  return {
    ...event,
    ...(message !== undefined && { message: scrubText(message) }),
    ...(exception?.values && {
      exception: { ...exception, values: exception.values.map(scrubException) },
    }),
    ...(extra && { extra: scrubRecord(extra) }),
    ...(contexts && {
      contexts: Object.fromEntries(
        Object.entries(contexts).map(([name, context]) => [
          name,
          isRecord(context) ? scrubRecord(context) : context,
        ]),
      ),
    }),
    ...(request && { request: scrubRequest(request) }),
    ...(user && { user: user.id === undefined ? {} : { id: user.id } }),
    ...(breadcrumbs && { breadcrumbs: breadcrumbs.map(scrubSentryBreadcrumb) }),
  };
}

/** beforeBreadcrumb: the breadcrumb with its message and data scrubbed. Never drops it. */
export function scrubSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  return {
    ...breadcrumb,
    ...(breadcrumb.message !== undefined && {
      message: scrubText(breadcrumb.message),
    }),
    ...(breadcrumb.data && { data: scrubRecord(breadcrumb.data) }),
  };
}

/** Spread into Sentry.init whenever Sentry is turned on (B134). */
export const SENTRY_PRIVACY_OPTIONS = {
  sendDefaultPii: false,
  beforeSend: scrubSentryEvent,
  beforeBreadcrumb: scrubSentryBreadcrumb,
} satisfies Pick<
  NodeOptions,
  'sendDefaultPii' | 'beforeSend' | 'beforeBreadcrumb'
>;
