/**
 * D-013: usernames the server generates when the app does not choose one. They fit the rule legacy clients are held to
 * (SignupDto.username: 3 to 20 characters of [a-z0-9_], lower case), so both kinds share one namespace and the unique
 * index on users.username.
 *
 * A candidate is a base taken from the name plus a random number. The number is always there, also on the first try: a
 * bare "emmapaul" handed out only when it is free would tell an unauthenticated caller whether "emmapaul" exists.
 */

export const USERNAME_MAX_LENGTH = 20;

/** Room for the longest suffix: base (at most 14) + 6 digits = 20. */
const BASE_MAX_LENGTH = USERNAME_MAX_LENGTH - 6;
const BASE_MIN_LENGTH = 3;
/** The base for a name with fewer than BASE_MIN_LENGTH Latin letters (a non-Latin script, or "A B"). */
const FALLBACK_BASE = 'user';

/**
 * How many candidates sign-up tries before giving up (a 503 to retry). The first 3 carry 4 digits, the rest 6: with n
 * accounts already on one base, a try collides with probability at most n / 10^4, then n / 10^6, so exhausting all 6 needs
 * a base with thousands of accounts and very bad luck.
 */
export const USERNAME_MAX_ATTEMPTS = 6;
const SHORT_SUFFIX_ATTEMPTS = 3;

/**
 * The base of a generated username: the first and last words of the name, accents removed (NFKD, combining marks
 * dropped), lower-cased, ASCII letters only, cut to 14 characters ("Adébáyọ̀ O'Neil-Smith" -> "adebayooneilsm"). Pure,
 * O(length of the name).
 */
export function usernameBase(fullName: string): string {
  const words = fullName
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(' ')
    .map((word) => word.replace(/[^a-z]/g, ''))
    .filter((word) => word !== '');
  const first = words[0] ?? '';
  const last = words.length > 1 ? words[words.length - 1] : '';
  const base = `${first}${last}`.slice(0, BASE_MAX_LENGTH);
  return base.length >= BASE_MIN_LENGTH ? base : FALLBACK_BASE;
}

/** A source of uniform integers in [0, maxExclusive): node:crypto's randomInt in production, fixed in tests. */
export type RandomInt = (maxExclusive: number) => number;

/**
 * The candidate for attempt `attempt` (0-based): the base and a zero-padded random number, 4 digits for the first
 * SHORT_SUFFIX_ATTEMPTS attempts and 6 after. Always within USERNAME_MAX_LENGTH and [a-z0-9]. Pure given `random`, O(1).
 */
export function usernameCandidate(
  base: string,
  attempt: number,
  random: RandomInt,
): string {
  const digits = attempt < SHORT_SUFFIX_ATTEMPTS ? 4 : 6;
  const suffix = String(random(10 ** digits)).padStart(digits, '0');
  return `${base.slice(0, USERNAME_MAX_LENGTH - digits)}${suffix}`;
}
