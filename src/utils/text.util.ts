/**
 * Postgres text cannot hold NUL, and jsonb can hold neither NUL nor half of a surrogate pair. One such character makes
 * the whole write fail, so text from customers is refused and text from providers is cleaned before it is saved.
 */
// eslint-disable-next-line no-control-regex -- matching NUL is the point: Postgres cannot store it
const UNSTORABLE = /[\u0000\uD800-\uDFFF]/u; // with the u flag, the range matches unpaired surrogates only
const UNSTORABLE_ALL = new RegExp(UNSTORABLE.source, 'gu');

/** True when any string inside `value`, object keys included, cannot be saved. */
export function hasUnstorableText(value: unknown): boolean {
  if (typeof value === 'string') return UNSTORABLE.test(value);
  if (Array.isArray(value)) return value.some(hasUnstorableText);
  if (value && typeof value === 'object') {
    return Object.entries(value).some(
      ([key, item]) => UNSTORABLE.test(key) || hasUnstorableText(item),
    );
  }
  return false;
}

/** Copy of parsed JSON with the characters Postgres cannot store removed. */
export function cleanJson<T>(value: T): T {
  return (hasUnstorableText(value) ? removeUnstorable(value) : value) as T;
}

function removeUnstorable(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(UNSTORABLE_ALL, '');
  if (Array.isArray(value)) return value.map(removeUnstorable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key.replace(UNSTORABLE_ALL, ''),
        removeUnstorable(item),
      ]),
    );
  }
  return value;
}

const MAX_LOGGED_LENGTH = 200;

/**
 * Short, masked version of a provider or library message for the logs. Emails, and digit runs long enough to be a phone,
 * account, BVN or NIN number, are removed. Never pass a request or response body: log its message only.
 */
export function redactForLog(value: unknown): string {
  const text = typeof value === 'string' ? value : errorText(value);
  return maskPersonalText(text).slice(0, MAX_LOGGED_LENGTH);
}

/**
 * `text` with emails, and digit runs long enough to be a phone, account, BVN or NIN number, masked; not shortened. The
 * one masking rule for logs (redactForLog) and error reports (sentry-scrub.ts). O(length).
 */
export function maskPersonalText(text: string): string {
  return text
    .replace(/[^\s@"'<>]+@[^\s@"'<>]+/g, '[email]')
    .replace(/\d{6,}/g, '[number]');
}

/** The `message` of an error or a provider's JSON error body, which HttpClient nests one level deeper. */
function errorText(value: unknown): string {
  for (let current = value, depth = 0; depth < 3; depth++) {
    if (!current || typeof current !== 'object' || !('message' in current))
      break;
    current = current.message;
    if (typeof current === 'string') return current;
  }
  return 'no message';
}
