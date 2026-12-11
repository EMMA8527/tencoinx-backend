/**
 * Usernames (D-013, D-019).
 *
 * - Generated at sign-up when the app does not choose one: "user" + 6 random digits, with no part of the name in it
 *   (D-019: a username is public, the name is personal data). The number is drawn on every try, so the answer never says
 *   whether a given username exists; the unique index on users.username decides.
 * - Chosen: by legacy apps at sign-up, or once afterwards through PATCH /user/me/username (D-019). Both follow
 *   USERNAME_PATTERN, stored lower case, so generated and chosen ones share one namespace.
 */

export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 20;
/** The chosen-username rule shipped apps already follow (SignupDto.username): letters, digits and underscores. */
export const USERNAME_PATTERN = /^[a-zA-Z0-9_]+$/;

/** D-019: the generated form, "user" + 6 digits ("user004821"). */
export const GENERATED_USERNAME_PREFIX = 'user';
const SUFFIX_DIGITS = 6;
const SUFFIX_RANGE = 10 ** SUFFIX_DIGITS;

/**
 * How many candidates sign-up tries before giving up (a 503 to retry). With n generated usernames already taken, a try
 * collides with probability n / 10^6, so 6 tries all fail with probability (n / 10^6)^6: negligible while n is small,
 * but the space is only a million (see FINDINGS: widen the suffix well before that many accounts).
 */
export const USERNAME_MAX_ATTEMPTS = 6;

/** A source of uniform integers in [0, maxExclusive): node:crypto's randomInt in production, fixed in tests. */
export type RandomInt = (maxExclusive: number) => number;

/** A generated username: "user" and a zero-padded random 6-digit number. Pure given `random`, O(1). */
export function generatedUsername(random: RandomInt): string {
  const suffix = String(random(SUFFIX_RANGE)).padStart(SUFFIX_DIGITS, '0');
  return `${GENERATED_USERNAME_PREFIX}${suffix}`;
}

/**
 * D-019: words a chosen username may not contain, so nobody can pose as the company, its staff or a partner
 * ("tencoinx_support", "Admin_1", "official_tcx"). Matched as substrings of the username's letters, lower case, so
 * underscores and digits cannot split a word ("ad_min" is "admin"). A false positive ("steam_fan" has "team") only asks
 * the customer to choose another name.
 */
export const RESERVED_USERNAME_WORDS: readonly string[] = [
  'tencoinx',
  'tencoin',
  'tcx',
  'support',
  'admin',
  'help',
  'official',
  'security',
  'team',
  'staff',
  'verify',
  'verified',
  'system',
  'moderator',
  'service',
  'noreply',
  'billing',
  'refund',
  'compliance',
  'cashier',
  'quidax',
  'flutterwave',
  'dojah',
  'yellowcard',
  'openxswitch',
  'termii',
];

/** Whether `username` contains a reserved word (RESERVED_USERNAME_WORDS). Pure, O(length · |words|). */
export function isReservedUsername(username: string): boolean {
  const letters = username.toLowerCase().replace(/[^a-z]/g, '');
  return RESERVED_USERNAME_WORDS.some((word) => letters.includes(word));
}
