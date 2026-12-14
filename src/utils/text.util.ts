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
 * How much of a message redactForLog masks: a small multiple of what it keeps, because masking shortens text ("[email]"
 * replaces an address), so text past MAX_LOGGED_LENGTH can move into the kept part. Bounding it first keeps the cost of
 * one log line O(1) whatever a provider or library sends.
 */
const MAX_MASKED_FOR_LOG = MAX_LOGGED_LENGTH * 4;

/** Characters an email is made of, as the mask reads them: anything but whitespace, "@", quotes and angle brackets. */
const EMAIL_CHAR = String.raw`[^\s@"'<>]`;

/**
 * An email: a run of EMAIL_CHARs, "@", a run of EMAIL_CHARs. The lookbehind lets a match start only where a run starts,
 * so a long run with no "@" is scanned once, not once from every position in it: O(length) rather than O(length²). It
 * matches exactly what `[^\s@"'<>]+@[^\s@"'<>]+` matched: that pattern's leftmost match in a run starts at the run's
 * first character, and every later search starts after a match, which ends at a non-EMAIL_CHAR or the end.
 */
const EMAIL = new RegExp(
  `(?<!${EMAIL_CHAR})${EMAIL_CHAR}+@${EMAIL_CHAR}+`,
  'g',
);

/** Six or more digits: a phone, account, BVN or NIN number. Linear: a shorter run is given up after at most 5 steps. */
const LONG_DIGIT_RUN = /\d{6,}/g;

/**
 * Short, masked version of a provider or library message for the logs. Emails, and digit runs long enough to be a phone,
 * account, BVN or NIN number, are removed. Never pass a request or response body: log its message only. O(1): the input
 * is cut to MAX_MASKED_FOR_LOG before it is masked.
 */
export function redactForLog(value: unknown): string {
  const text = typeof value === 'string' ? value : errorText(value);
  return maskPersonalText(boundForMasking(text, MAX_MASKED_FOR_LOG)).slice(
    0,
    MAX_LOGGED_LENGTH,
  );
}

/**
 * `text` cut to at most `limit` characters, for masking. When it is cut, the run of EMAIL_CHARs the cut lands in is
 * dropped too: half an email or half a phone number would no longer look like one, and would get past the mask.
 * O(limit).
 */
export function boundForMasking(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  while (end > 0 && isEmailChar(text.charCodeAt(end - 1))) end--;
  return `${text.slice(0, end)}[cut]`;
}

const NOT_EMAIL_CHAR = /[\s@"'<>]/;

/** True for a character EMAIL_CHAR matches (not whitespace, "@", quotes or angle brackets). */
function isEmailChar(code: number): boolean {
  return !NOT_EMAIL_CHAR.test(String.fromCharCode(code));
}

/**
 * `text` with emails, and digit runs long enough to be a phone, account, BVN or NIN number, masked; not shortened. The
 * one masking rule for logs (redactForLog) and error reports (sentry-scrub.ts). O(length): both patterns are linear.
 */
export function maskPersonalText(text: string): string {
  return text.replace(EMAIL, '[email]').replace(LONG_DIGIT_RUN, '[number]');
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

/**
 * A path or URL without the secret of an admin's invitation link (GET /admin/auth/invitations/:token), the one token this
 * API takes in a path: whoever holds it can take up the invitation, so no log or error report may keep it.
 */
export function withoutLinkSecret(path: string): string {
  return path.replace(
    /(\/invitations\/)(?!accept(?:$|[/?#]))[^/?#\s]+/gi,
    '$1:token',
  );
}
