/**
 * Usernames (D-013, D-019, B28.2 N3/N5).
 *
 * - Generated at sign-up when the app does not choose one: "user" + 8 random base-32 characters, with no part of the name
 *   in it (D-019: a username is public, the name is personal data). B28.2 N3: 32^8 (about 1.1e12) names, so they cannot
 *   be walked like the 6-digit ones could (find-recipient by username). Drawn on every try, so the answer never says
 *   whether a given username exists; the unique index on users.username decides.
 * - Chosen: by legacy apps at sign-up, or once afterwards through PATCH /user/me/username (D-019). Both follow
 *   USERNAME_PATTERN, stored lower case, so generated and chosen ones share one namespace.
 */

export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 20;
/** The chosen-username rule shipped apps already follow (SignupDto.username): letters, digits and underscores. */
export const USERNAME_PATTERN = /^[a-zA-Z0-9_]+$/;

/** D-019: the generated form's prefix ("userk7m2q9xa"). */
export const GENERATED_USERNAME_PREFIX = 'user';
/**
 * B28.2 N3: 32 symbols without the look-alikes 0, 1, l and o (lower-case letters but l and o, then 2-9), so a generated
 * name read aloud or copied by eye is not mistyped. Every symbol is in USERNAME_PATTERN.
 */
export const GENERATED_USERNAME_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const SUFFIX_LENGTH = 8;
const ALPHABET_BITS = 5;
/** 32^8 = 2^40: one draw covers the whole suffix, well inside node:crypto randomInt's 2^48 range. */
export const GENERATED_SUFFIX_RANGE = 2 ** (ALPHABET_BITS * SUFFIX_LENGTH);

/**
 * How many candidates sign-up tries before giving up (a 503 to retry). With n generated usernames already taken, a try
 * collides with probability n / 2^40, so 6 tries all fail with probability (n / 2^40)^6: never, in practice. A candidate
 * that spells a reserved word also uses a try (probability well under 1e-3 per draw).
 */
export const USERNAME_MAX_ATTEMPTS = 6;

/** A source of uniform integers in [0, maxExclusive): node:crypto's randomInt in production, fixed in tests. */
export type RandomInt = (maxExclusive: number) => number;

/**
 * A generated username: "user" and 8 base-32 symbols from one uniform draw in [0, 2^40), most significant symbol
 * first. Pure given `random`, O(1). Throws on a draw outside the range (a broken source must not yield a short name).
 */
export function generatedUsername(random: RandomInt): string {
  const draw = random(GENERATED_SUFFIX_RANGE);
  if (
    !Number.isSafeInteger(draw) ||
    draw < 0 ||
    draw >= GENERATED_SUFFIX_RANGE
  ) {
    throw new RangeError('generatedUsername: draw out of range');
  }
  let rest = draw;
  const symbols = new Array<string>(SUFFIX_LENGTH);
  for (let i = SUFFIX_LENGTH - 1; i >= 0; i -= 1) {
    symbols[i] = GENERATED_USERNAME_ALPHABET[rest % 32];
    rest = Math.floor(rest / 32);
  }
  return `${GENERATED_USERNAME_PREFIX}${symbols.join('')}`;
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

/**
 * B28.2 N5: digits read as letters ("4dm1n" is "admin"). 1 reads as i or l, so it is kept as a wildcard and matched
 * against either (matchesAt); every other digit is folded here, and digits that read as no letter (2, 6, 9) are dropped
 * like underscores.
 */
const LEET_LETTERS: Readonly<Record<string, string>> = {
  '0': 'o',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
};
const ONE = '1';

/** Lower case, leet digits folded, 1 kept as a wildcard, everything else that is not a letter dropped. O(length). */
function foldForReservedCheck(username: string): string {
  let folded = '';
  for (const ch of username.toLowerCase()) {
    if (ch >= 'a' && ch <= 'z') folded += ch;
    else if (ch === ONE) folded += ONE;
    else if (Object.hasOwn(LEET_LETTERS, ch)) folded += LEET_LETTERS[ch];
  }
  return folded;
}

/** Whether `word` occurs in `folded` at `start`, a wildcard 1 standing for i or l. O(|word|). */
function matchesAt(folded: string, word: string, start: number): boolean {
  for (let j = 0; j < word.length; j += 1) {
    const c = folded[start + j];
    const w = word[j];
    if (c !== w && !(c === ONE && (w === 'i' || w === 'l'))) return false;
  }
  return true;
}

/**
 * Whether `username` contains a reserved word (RESERVED_USERNAME_WORDS) once leet digits are read as letters
 * (B28.2 N5) and separators dropped: "4dm1n", "supp0rt", "he1p", "t3nc01nx" and "ad_min" are all reserved. Pure.
 * O(n * W) for a username of n characters (at most 20) and W the total length of the reserved words (about 170): a
 * direct scan beats building an automaton at these sizes.
 */
export function isReservedUsername(username: string): boolean {
  const folded = foldForReservedCheck(username);
  return RESERVED_USERNAME_WORDS.some((word) => {
    for (let start = 0; start + word.length <= folded.length; start += 1) {
      if (matchesAt(folded, word, start)) return true;
    }
    return false;
  });
}

/**
 * B181, B28.2 N5: whether a legacy sign-up's chosen username is held to the reserved-word rule too. OFF: shipped apps
 * would get a new 422 for "admin" and the like, which is a CTO call (B181). Turning it on is this one constant.
 */
export const RESERVED_USERNAMES_AT_LEGACY_SIGNUP = false;
