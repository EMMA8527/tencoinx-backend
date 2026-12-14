import { Logger } from '@nestjs/common';
import type {
  Breadcrumb,
  ErrorEvent,
  Exception,
  NodeOptions,
  RequestEventData,
} from '@sentry/nestjs';
import {
  boundForMasking,
  maskPersonalText,
  withoutLinkSecret,
} from '../../utils/text.util';

/**
 * B134: what an error report may carry. Pure functions, so they can be tested without a Sentry client.
 *
 * Why: a Postgres error quotes the data it refused. A CHECK violation's `detail` is "Failing row contains (…)", the whole
 * row (phone, names, …); a unique violation's is "Key (phone)=(…) already exists"; `where` can quote values too. The pg
 * adapter puts them on the Prisma error's plain-object `cause`, which Sentry attaches to the event when error-data
 * integrations are on (extraErrorDataIntegration puts it under contexts). An HTTP client error carries the request it
 * sent (`config.data`, `config.headers`: the customer's details and our provider keys). So every report, transaction,
 * span, log and breadcrumb is scrubbed before it leaves:
 * - `detail`, `where`, `internalQuery` and query strings/fragments are dropped wherever they appear, at any depth;
 * - under `extra` and `contexts`, an HTTP exchange (`config`, `headers`, `data`, `body`, `request`, `response`) is
 *   dropped whole;
 * - a key whose name CONTAINS a personal or secret fragment (token, key, pass, pin, otp, bvn, nin, phone, email, name,
 *   address, account, card, …; isPersonalKey) is masked, so `x-private-key`, `accessToken`, `walletAddress`, `newPin`
 *   are caught as well as `pin`. It over-masks on purpose (`hostname`, `running`); a short allowlist keeps the schema
 *   names a database error is useless without;
 * - every remaining string is cut to MAX_STRING_LENGTH, then has the Postgres value quotes cut ("Failing row contains
 *   (…", "Key (…)=(…" through to the end), personal JSON pairs and `key=value` pairs masked, and emails and long digit
 *   runs masked (maskPersonalText, the rule logs use);
 * - URL-valued keys lose their query and fragment; SQL-valued keys lose their string literals;
 * - the request keeps its method, its path (no query) and a few harmless headers; the body, cookies and env are dropped;
 * - the user keeps only the id; stack frames lose their local variables.
 * The hooks in SENTRY_PRIVACY_OPTIONS fail closed: if scrubbing throws, the event, transaction, log or breadcrumb is
 * dropped (a span, which Sentry does not let a hook drop, is sent with no attributes or description).
 *
 * Status (B27): Sentry is NOT initialised in this backend (no Sentry.init, no SentryModule), so `@SentryExceptionCaptured`
 * is a no-op and nothing is sent today. Whoever turns Sentry on must spread SENTRY_PRIVACY_OPTIONS into Sentry.init.
 *
 * Cost: O(size of the event): every string is bounded before any pattern runs, every pattern is linear in its input
 * (or, for the Postgres cuts, at worst quadratic in the bounded MAX_STRING_LENGTH), and depth is bounded by MAX_DEPTH.
 * Sentry normalises an event (depth 3 by default) before beforeSend, so there are no cycles; the depth bound is a second
 * guard.
 */

type SpanJSON = Parameters<NonNullable<NodeOptions['beforeSendSpan']>>[0];
type SpanAttributes = SpanJSON['data'];
type TransactionEvent = Parameters<
  NonNullable<NodeOptions['beforeSendTransaction']>
>[0];
type SentryLog = Parameters<NonNullable<NodeOptions['beforeSendLog']>>[0];
type Mechanism = NonNullable<Exception['mechanism']>;
type SentryEvent = ErrorEvent | TransactionEvent;

const REDACTED = '[redacted]';
const MAX_DEPTH = 12;
/** The longest string a report keeps; longer ones are cut (boundForMasking) before any pattern runs. */
const MAX_STRING_LENGTH = 4096;

/** Fields that quote row values or SQL, and query strings and fragments: dropped. Compared by normaliseKey. */
const DROPPED_KEYS: ReadonlySet<string> = new Set([
  'detail',
  'where',
  'internalquery',
  'querystring',
  'query',
  'httpquery',
  'urlquery',
  'fragment',
  'httpfragment',
  'urlfragment',
]);

/** Under `extra` and `contexts`: an HTTP client's request or response (axios `config.data`, `config.headers`): dropped. */
const TRANSPORT_KEYS: ReadonlySet<string> = new Set([
  'config',
  'headers',
  'data',
  'body',
  'request',
  'response',
]);

/** In span and log attributes: any key containing one of these (`http.request.header.x_api_key`, `http.request.body`). */
const TRANSPORT_ATTRIBUTE_FRAGMENTS: readonly string[] = [
  'header',
  'body',
  'cookie',
];

/** A normalised key containing any of these is personal data or a secret: its value is masked. */
const PERSONAL_KEY_FRAGMENTS: readonly string[] = [
  'token',
  'secret',
  'key',
  'password',
  'pass',
  'pin',
  'otp',
  'bvn',
  'nin',
  'phone',
  'msisdn',
  'mobile',
  'email',
  'name',
  'address',
  'dob',
  'birth',
  'authorization',
  'signature',
  'hash',
  'cookie',
  'account',
  'card',
  'iban',
];

/** Whole keys that are personal but too short to be fragments (`to` is in `total`, `ip` in `zip`): masked. */
const PERSONAL_KEYS_EXACT: ReadonlySet<string> = new Set([
  'to',
  'from',
  'cc',
  'bcc',
  'replyto',
  'recipient',
  'recipients',
  'sender',
  'ip',
]);

/**
 * Keys a fragment catches that only ever hold schema names, which a database error is no use without: kept. Anything
 * not listed is masked (over-masking is the safe side).
 */
const SAFE_KEYS: ReadonlySet<string> = new Set([
  'modelname',
  'constraintname',
  'tablename',
  'columnname',
]);

/** Keys holding a URL: kept without the query string or fragment. */
const URL_KEYS: ReadonlySet<string> = new Set([
  'url',
  'urlfull',
  'httpurl',
  'httptarget',
  'requesturl',
]);

/** Keys holding SQL: kept without string literals. */
const SQL_KEYS: ReadonlySet<string> = new Set([
  'dbstatement',
  'dbquerytext',
  'statement',
]);

/**
 * Contexts the SDK fills with platform descriptors (`os.name` is "Darwin", `runtime.name` is "node"): their scalars are
 * kept, text-scrubbed, without key masking, and anything nested is dropped. Every other context is scrubbed in full.
 */
const DESCRIPTOR_CONTEXTS: ReadonlySet<string> = new Set([
  'os',
  'runtime',
  'culture',
  'cloud_resource',
]);

/** Request headers worth keeping; every other header is dropped (auth, cookies, provider signatures, forwarded IPs). */
const KEPT_HEADERS: ReadonlySet<string> = new Set([
  'content-type',
  'content-length',
  'user-agent',
  'x-request-id',
]);

/** "phone_number", "Phone-Number", "phone.number" and "phoneNumber" are one key. */
function normaliseKey(key: string): string {
  return key.toLowerCase().replace(/[_\-\s.]/g, '');
}

/** True when a key (normalised) names personal data or a secret. O(fragments × key length). */
export function isPersonalKey(key: string): boolean {
  const normalised = normaliseKey(key);
  if (SAFE_KEYS.has(normalised)) return false;
  return (
    PERSONAL_KEYS_EXACT.has(normalised) ||
    PERSONAL_KEY_FRAGMENTS.some((fragment) => normalised.includes(fragment))
  );
}

/**
 * Where a key sits, which decides what else is dropped: `payload` is anything under `extra`, `contexts` or breadcrumb
 * data (HTTP exchanges dropped); `attributes` is span and log attributes (header, body and cookie attributes dropped).
 */
type KeyScope = 'payload' | 'attributes';

type KeyRule = 'drop' | 'redact' | 'url' | 'sql' | 'scrub';

/** What happens to the value under `key`. The one classifier every part of a report goes through. */
function keyRule(key: string, scope: KeyScope): KeyRule {
  const normalised = normaliseKey(key);
  if (DROPPED_KEYS.has(normalised)) return 'drop';
  if (scope === 'payload' && TRANSPORT_KEYS.has(normalised)) return 'drop';
  if (
    scope === 'attributes' &&
    TRANSPORT_ATTRIBUTE_FRAGMENTS.some((fragment) =>
      normalised.includes(fragment),
    )
  )
    return 'drop';
  if (isPersonalKey(key)) return 'redact';
  if (URL_KEYS.has(normalised)) return 'url';
  if (SQL_KEYS.has(normalised)) return 'sql';
  return 'scrub';
}

/** A URL without its query string or fragment (they can carry search terms and other personal data). */
function withoutQuery(url: string): string {
  return withoutLinkSecret(url.replace(/[?#][\s\S]*$/, ''));
}

/** A JSON pair inside text: `"key": "value"` or `"key": 123`. Linear: the key is at most 64 characters. */
const JSON_PAIR =
  /"([^"\\]{1,64})"(\s*:\s*)(?:"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*)/g;
/** A `key=value` pair inside text (a query string or form body quoted in a message). */
const KEY_VALUE_PAIR = /\b([A-Za-z][\w.-]{0,63})=([^&\s"'<>;,]*)/g;

/**
 * A message with the Postgres value quotes cut and personal data masked. "Failing row contains (…" and "Key (cols)=(…"
 * keep nothing after the value parenthesis opens, through to the END of the text: a value may contain ")" or a newline,
 * so there is no safe place to resume. The column list is matched lazily, so an expression index ("Key
 * (lower(email::text))=(…") is cut too. Then JSON and `key=value` pairs whose key is personal are masked, then emails and
 * long digit runs. The text is first cut to MAX_STRING_LENGTH.
 */
export function scrubText(text: string): string {
  return maskPersonalText(
    withoutLinkSecret(boundForMasking(text, MAX_STRING_LENGTH))
      .replace(/(Failing row contains \()[\s\S]*$/, `$1${REDACTED})`)
      .replace(/(Key \(.*?\)=\()[\s\S]*$/, `$1${REDACTED})`)
      .replace(JSON_PAIR, (pair, key: string, colon: string) =>
        isPersonalKey(key) ? `"${key}"${colon}"${REDACTED}"` : pair,
      )
      .replace(KEY_VALUE_PAIR, (pair, key: string) =>
        isPersonalKey(key) ? `${key}=${REDACTED}` : pair,
      ),
  );
}

/** SQL without its string literals (a raw statement can inline values), then scrubText. */
function scrubSql(sql: string): string {
  return scrubText(
    boundForMasking(sql, MAX_STRING_LENGTH).replace(/'(?:[^']|'')*'/g, "'?'"),
  );
}

/** A string under a key, by the key's rule (never 'drop' or 'redact': those are handled before the value is read). */
function scrubStringByRule(value: string, rule: KeyRule): string {
  if (rule === 'url') return scrubText(withoutQuery(value));
  if (rule === 'sql') return scrubSql(value);
  return scrubText(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scrubValue(value: unknown, depth: number, scope: KeyScope): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value))
    return value.map((item) => scrubValue(item, depth + 1, scope));
  return isRecord(value) ? scrubRecord(value, depth + 1, scope) : value;
}

/** A copy of `record` with each key handled by keyRule, at any depth below it. */
export function scrubRecord(
  record: Record<string, unknown>,
  depth = 0,
  scope: KeyScope = 'payload',
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    const rule = keyRule(key, scope);
    if (rule === 'drop') continue;
    if (rule === 'redact') out[key] = REDACTED;
    else if (typeof item === 'string') out[key] = scrubStringByRule(item, rule);
    else out[key] = scrubValue(item, depth, scope);
  }
  return out;
}

/** Span or log attributes: scalars only (as Sentry sends them), each by keyRule in the `attributes` scope. */
function scrubAttributes(attributes: SpanAttributes): SpanAttributes {
  const out: SpanAttributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    const rule = keyRule(key, 'attributes');
    if (rule === 'drop') continue;
    if (rule === 'redact') out[key] = REDACTED;
    else if (typeof value === 'string')
      out[key] = scrubStringByRule(value, rule);
    else if (Array.isArray(value))
      // An array of text could hold anything; numbers and booleans cannot be personal text.
      out[key] = value.some((item) => typeof item === 'string')
        ? REDACTED
        : value;
    else out[key] = value;
  }
  return out;
}

/** Log attributes are typed `unknown`: scalars as span attributes are, anything nested as a payload. */
function scrubLogAttributes(
  attributes: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    const rule = keyRule(key, 'attributes');
    if (rule === 'drop') continue;
    if (rule === 'redact') out[key] = REDACTED;
    else if (typeof value === 'string')
      out[key] = scrubStringByRule(value, rule);
    else out[key] = scrubValue(value, 0, 'payload');
  }
  return out;
}

/** `exception.mechanism.data` (text and flags only). */
function scrubMechanismData(
  data: NonNullable<Mechanism['data']>,
): NonNullable<Mechanism['data']> {
  const out: NonNullable<Mechanism['data']> = {};
  for (const [key, value] of Object.entries(data)) {
    const rule = keyRule(key, 'payload');
    if (rule === 'drop') continue;
    if (rule === 'redact') out[key] = REDACTED;
    else
      out[key] =
        typeof value === 'string' ? scrubStringByRule(value, rule) : value;
  }
  return out;
}

function scrubException(exception: Exception): Exception {
  const { stacktrace, mechanism } = exception;
  return {
    ...exception,
    ...(exception.value !== undefined && {
      value: scrubText(exception.value),
    }),
    ...(mechanism?.data && {
      mechanism: { ...mechanism, data: scrubMechanismData(mechanism.data) },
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

/** A descriptor context (DESCRIPTOR_CONTEXTS): its scalars, text-scrubbed; nothing nested. */
function scrubDescriptorContext(
  context: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context)) {
    if (typeof value === 'string') out[key] = scrubText(value);
    else if (typeof value === 'number' || typeof value === 'boolean')
      out[key] = value;
  }
  return out;
}

type TraceContext = NonNullable<NonNullable<SentryEvent['contexts']>['trace']>;

/**
 * The trace context: its ids kept (random hex), the rest scrubbed as a payload, and its `data` (the root span's
 * attributes) as attributes.
 */
function scrubTraceContext(context: TraceContext): TraceContext {
  const { data, span_id, trace_id, ...rest } = context;
  return {
    ...scrubRecord(rest),
    span_id,
    trace_id,
    ...(isRecord(data) && { data: scrubLogAttributes(data) }),
  };
}

function scrubContexts(
  contexts: NonNullable<SentryEvent['contexts']>,
): NonNullable<SentryEvent['contexts']> {
  const { trace, ...others } = contexts;
  const out: NonNullable<SentryEvent['contexts']> = {};
  for (const [name, context] of Object.entries(others)) {
    // A context named for what it holds ("response", "TokenExpiredError") goes whole, as such a key would.
    const rule = keyRule(name, 'payload');
    if (!isRecord(context) || rule === 'drop' || rule === 'redact') continue;
    out[name] = DESCRIPTOR_CONTEXTS.has(name)
      ? scrubDescriptorContext(context)
      : scrubRecord(context);
  }
  if (trace) out.trace = scrubTraceContext(trace);
  return out;
}

function scrubTags(
  tags: NonNullable<SentryEvent['tags']>,
): NonNullable<SentryEvent['tags']> {
  const out: NonNullable<SentryEvent['tags']> = {};
  for (const [key, value] of Object.entries(tags)) {
    const rule = keyRule(key, 'attributes');
    if (rule === 'drop') continue;
    if (rule === 'redact') out[key] = REDACTED;
    else
      out[key] =
        typeof value === 'string' ? scrubStringByRule(value, rule) : value;
  }
  return out;
}

/** The parts every event has, error or transaction. */
function scrubEvent<E extends SentryEvent>(event: E): E {
  const {
    exception,
    extra,
    contexts,
    request,
    user,
    breadcrumbs,
    message,
    logentry,
    tags,
    transaction,
    spans,
  } = event;
  return {
    ...event,
    ...(message !== undefined && { message: scrubText(message) }),
    ...(logentry && {
      logentry: {
        ...(logentry.message !== undefined && {
          message: scrubText(logentry.message),
        }),
        ...(logentry.params && {
          params: logentry.params.map((param) =>
            scrubValue(param, 0, 'payload'),
          ),
        }),
      },
    }),
    ...(transaction !== undefined && {
      transaction: scrubText(withoutQuery(transaction)),
    }),
    ...(exception?.values && {
      exception: { ...exception, values: exception.values.map(scrubException) },
    }),
    ...(tags && { tags: scrubTags(tags) }),
    ...(extra && { extra: scrubRecord(extra) }),
    ...(contexts && { contexts: scrubContexts(contexts) }),
    ...(request && { request: scrubRequest(request) }),
    ...(user && { user: user.id === undefined ? {} : { id: user.id } }),
    ...(breadcrumbs && { breadcrumbs: breadcrumbs.map(scrubSentryBreadcrumb) }),
    ...(spans && { spans: spans.map(scrubSentrySpan) }),
  };
}

/** beforeSend's scrub: the event with personal data and Postgres row quotes removed (see the module comment). */
export function scrubSentryEvent(event: ErrorEvent): ErrorEvent {
  return scrubEvent(event);
}

/** beforeSendTransaction's scrub: the transaction, its spans and the root span's attributes scrubbed. */
export function scrubSentryTransaction(
  event: TransactionEvent,
): TransactionEvent {
  return scrubEvent(event);
}

/** beforeBreadcrumb's scrub: the message and data scrubbed; `http.query` and `http.fragment` dropped. */
export function scrubSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  return {
    ...breadcrumb,
    ...(breadcrumb.message !== undefined && {
      message: scrubText(breadcrumb.message),
    }),
    ...(breadcrumb.data && { data: scrubRecord(breadcrumb.data) }),
  };
}

/**
 * beforeSendSpan's scrub: the attributes (`url.full`, `http.query`, `db.statement`, …) and the description. A database
 * span's description is its SQL (literals removed); any other's can be a URL (query removed).
 */
export function scrubSentrySpan(span: SpanJSON): SpanJSON {
  const isDatabase = span.op?.startsWith('db') ?? false;
  return {
    ...span,
    data: scrubAttributes(span.data),
    ...(span.description !== undefined && {
      description: isDatabase
        ? scrubSql(span.description)
        : scrubText(withoutQuery(span.description)),
    }),
  };
}

/** beforeSendLog's scrub: the message (a plain string from here on) and the attributes. */
export function scrubSentryLog(log: SentryLog): SentryLog {
  return {
    ...log,
    message: scrubText(String(log.message)),
    ...(log.attributes && { attributes: scrubLogAttributes(log.attributes) }),
  };
}

const privacyLogger = new Logger('SentryPrivacy');

/** A scrub that threw: say so (no event content, which is what could not be cleaned), and let the caller drop it. */
function reportScrubFailure(what: string, error: unknown): void {
  const name = error instanceof Error ? error.name : typeof error;
  privacyLogger.error(
    `Sentry ${what} dropped: the privacy scrub failed (${name})`,
  );
}

/** Runs `scrub`; when it throws, reports it and answers `fallback()` (fail closed). */
function failClosed<T, R>(
  what: string,
  scrub: (value: T) => R,
  fallback: (value: T) => R,
): (value: T) => R {
  return (value) => {
    try {
      return scrub(value);
    } catch (error) {
      reportScrubFailure(what, error);
      return fallback(value);
    }
  };
}

/**
 * A span whose scrub failed: Sentry gives beforeSendSpan no way to drop one, so it keeps only its ids, timing, op and
 * status; no attributes, no description.
 */
function bareSpan(span: SpanJSON): SpanJSON {
  return {
    span_id: span.span_id,
    trace_id: span.trace_id,
    start_timestamp: span.start_timestamp,
    timestamp: span.timestamp,
    parent_span_id: span.parent_span_id,
    op: span.op,
    status: span.status,
    data: {},
  };
}

const dropped = (): null => null;

/** Spread into Sentry.init whenever Sentry is turned on (B134). Every hook fails closed. */
export const SENTRY_PRIVACY_OPTIONS = {
  sendDefaultPii: false,
  beforeSend: failClosed<ErrorEvent, ErrorEvent | null>(
    'event',
    scrubSentryEvent,
    dropped,
  ),
  beforeSendTransaction: failClosed<TransactionEvent, TransactionEvent | null>(
    'transaction',
    scrubSentryTransaction,
    dropped,
  ),
  beforeSendSpan: failClosed('span', scrubSentrySpan, bareSpan),
  beforeSendLog: failClosed<SentryLog, SentryLog | null>(
    'log',
    scrubSentryLog,
    dropped,
  ),
  beforeBreadcrumb: failClosed<Breadcrumb, Breadcrumb | null>(
    'breadcrumb',
    scrubSentryBreadcrumb,
    dropped,
  ),
} satisfies Pick<
  NodeOptions,
  | 'sendDefaultPii'
  | 'beforeSend'
  | 'beforeSendTransaction'
  | 'beforeSendSpan'
  | 'beforeSendLog'
  | 'beforeBreadcrumb'
>;
