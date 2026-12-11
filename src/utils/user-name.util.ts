type UserNameParts = {
  firstName?: string | null;
  otherName?: string | null;
  lastName?: string | null;
};

export function formatUserName(user: UserNameParts): string {
  return [user.firstName, user.otherName, user.lastName]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .join(' ');
}

/**
 * D-013: the longest full name, counted after normalizeFullName in UTF-16 code units. A legacy sign-up's "first last"
 * is held to it too. There is no separate minimum: two words of at least one letter each already need 3 characters.
 */
export const FULL_NAME_MAX_LENGTH = 100;

/**
 * B28.1 F2: the most combining marks one letter may carry. Two covers Yoruba's tone mark over an underdot ("Ọ̀" is
 * O + U+0323 + U+0300 in NFD) and Vietnamese ("ệ"); a third is decoration ("Zalgo" text), never a name.
 */
export const MAX_MARKS_PER_LETTER = 2;

/**
 * Why a name is refused, from the first word that fails, so the customer is told the actual problem.
 * - blank: nothing is left after normalising.
 * - one_word: a full name needs at least a first and a last name.
 * - too_long: over FULL_NAME_MAX_LENGTH.
 * - characters: a character that is not a letter, combining mark, space, hyphen, apostrophe or full stop, an invisible
 *   one (a Default_Ignorable_Code_Point or a Hangul filler), or a letter of a script names are not taken in.
 * - placement: a hyphen or apostrophe that is not between letters, a full stop that does not end an initial, or a
 *   combining mark with no letter before it.
 * - marks: more than MAX_MARKS_PER_LETTER combining marks on one letter.
 * - mixed_script: one word mixes scripts ("Pаul" with a Cyrillic "а").
 */
export type NameRefusal =
  | 'blank'
  | 'one_word'
  | 'too_long'
  | 'characters'
  | 'placement'
  | 'marks'
  | 'mixed_script';

/** The name field a refusal is worded for. */
export type NameField = 'fullName' | 'firstName' | 'lastName';

const FIELD_LABEL: Record<NameField, string> = {
  fullName: 'Full name',
  firstName: 'First name',
  lastName: 'Last name',
};

/** D-019: the refusal for a full name with fewer than two names. */
export const NAME_TWO_NAMES_REQUIRED =
  'Enter your first and last name: at least two names are required';

/** The 422 message for a refusal, in plain words. Pure, O(1). */
export function nameRefusalMessage(
  refusal: NameRefusal,
  field: NameField,
): string {
  const label = FIELD_LABEL[field];
  switch (refusal) {
    case 'blank':
      // The legacy wording is kept for shipped apps ("firstName must not be blank").
      return field === 'fullName'
        ? NAME_TWO_NAMES_REQUIRED
        : `${field} must not be blank`;
    case 'one_word':
      // D-019: two names are required; single legal names are not supported.
      return NAME_TWO_NAMES_REQUIRED;
    case 'too_long':
      return `${label} must be at most ${FULL_NAME_MAX_LENGTH} characters`;
    case 'characters':
      return `${label} can only contain letters, spaces, hyphens, apostrophes and full stops`;
    case 'placement':
      return `${label}: hyphens and apostrophes must sit between letters, and a full stop can only follow an initial`;
    case 'marks':
      return `${label} has too many accent marks on one letter`;
    case 'mixed_script':
      return `${label}: write each name in one alphabet`;
    default: {
      const unreachable: never = refusal;
      throw new Error(`Unhandled name refusal ${String(unreachable)}`);
    }
  }
}

/**
 * The scripts a name word may be written in: the Recommended scripts of UAX #31 (Table 4), plus the Limited Use scripts
 * of West and North Africa, where the customers are (Adlam, N'Ko, Vai, Bamum, Tifinagh). A letter of any other script
 * (Runic, Ogham, Linear B, ...) is refused as a character names are not taken in. Common and Inherited characters belong
 * to every script (UTS #39 §5.1) and never narrow a word's script.
 */
const NAME_SCRIPTS = [
  'Arabic',
  'Armenian',
  'Bengali',
  'Bopomofo',
  'Cyrillic',
  'Devanagari',
  'Ethiopic',
  'Georgian',
  'Greek',
  'Gujarati',
  'Gurmukhi',
  'Han',
  'Hangul',
  'Hebrew',
  'Hiragana',
  'Kannada',
  'Katakana',
  'Khmer',
  'Lao',
  'Latin',
  'Malayalam',
  'Myanmar',
  'Oriya',
  'Sinhala',
  'Tamil',
  'Telugu',
  'Thaana',
  'Thai',
  'Tibetan',
  'Adlam',
  'Nko',
  'Vai',
  'Bamum',
  'Tifinagh',
] as const;

type NameScript = (typeof NAME_SCRIPTS)[number];
/** UTS #39 §5.1 augmented scripts: Japanese, Korean and Han with Bopomofo writing legitimately mix Han with kana or Hangul. */
type ResolvedScript = NameScript | 'Jpan' | 'Kore' | 'Hanb';

const SCRIPT_TESTS: readonly (readonly [NameScript, RegExp])[] =
  NAME_SCRIPTS.map(
    (script) =>
      [
        script,
        new RegExp(String.raw`^\p{Script_Extensions=${script}}$`, 'u'),
      ] as const,
  );

const AUGMENTED: Partial<Record<NameScript, readonly ResolvedScript[]>> = {
  Han: ['Jpan', 'Kore', 'Hanb'],
  Hiragana: ['Jpan'],
  Katakana: ['Jpan'],
  Hangul: ['Kore'],
  Bopomofo: ['Hanb'],
};

/** Characters that belong to every script: they never narrow a word's script set. */
const SCRIPT_NEUTRAL =
  /^[\p{Script_Extensions=Common}\p{Script_Extensions=Inherited}]$/u;

/**
 * The augmented script-extension set of one letter or mark, limited to NAME_SCRIPTS (empty when it has none of them),
 * or null when it is script-neutral. O(|NAME_SCRIPTS|).
 */
function resolvedScripts(char: string): ReadonlySet<ResolvedScript> | null {
  if (SCRIPT_NEUTRAL.test(char)) return null;
  const scripts = new Set<ResolvedScript>();
  for (const [script, test] of SCRIPT_TESTS) {
    if (!test.test(char)) continue;
    scripts.add(script);
    for (const augmented of AUGMENTED[script] ?? []) scripts.add(augmented);
  }
  return scripts;
}

function intersect<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): Set<T> {
  const both = new Set<T>();
  for (const item of a) if (b.has(item)) both.add(item);
  return both;
}

const LETTER = /^\p{L}$/u;
const MARK = /^\p{M}$/u;
/**
 * Invisible characters, refused anywhere in a name: every Default_Ignorable_Code_Point (zero-width joiners and spaces,
 * bidi controls, variation selectors, the combining grapheme joiner, soft hyphens) and the Hangul fillers, which are
 * letters that render as nothing. The fillers are listed although the property covers them in current Unicode, so the
 * rule does not depend on the runtime's Unicode version.
 */
const INVISIBLE = /^[\p{Default_Ignorable_Code_Point}ᅟᅠㅤﾠ]$/u;
/** Between letters only, once at a time: "Mary-Jane", "O'Neil", "D’Angelo". */
const INNER_SEPARATORS: ReadonlySet<string> = new Set(['-', "'", '’']);

/**
 * Why one word (no spaces) is not a name word, or null when it is one. A name word is
 *   unit+ (separator unit+)*    or    one unit followed by "." (an initial: "O.", "S.")
 * where a unit is a letter with at most MAX_MARKS_PER_LETTER combining marks, a separator is a hyphen or an apostrophe,
 * and every letter and mark shares at least one script (script extensions, augmented as in UTS #39). One pass over the
 * code points with O(|NAME_SCRIPTS|) work each: linear in the word, no backtracking.
 */
function nameWordRefusal(word: string): NameRefusal | null {
  let letters = 0;
  let marksOnLetter = 0;
  let previous: 'none' | 'letter' | 'separator' | 'stop' = 'none';
  let scripts: ReadonlySet<ResolvedScript> | null = null;

  for (const char of word) {
    if (INVISIBLE.test(char)) return 'characters';
    const isLetter = LETTER.test(char);
    const isMark = !isLetter && MARK.test(char);
    if (previous === 'stop') {
      // Nothing follows an initial's full stop inside a word ("O.K" is not a name word).
      return isLetter || isMark || INNER_SEPARATORS.has(char) || char === '.'
        ? 'placement'
        : 'characters';
    }
    if (isLetter) {
      letters += 1;
      marksOnLetter = 0;
      previous = 'letter';
    } else if (isMark) {
      if (previous !== 'letter') return 'characters';
      marksOnLetter += 1;
      if (marksOnLetter > MAX_MARKS_PER_LETTER) return 'marks';
    } else if (INNER_SEPARATORS.has(char)) {
      if (previous !== 'letter') return 'placement';
      previous = 'separator';
      continue;
    } else if (char === '.') {
      if (previous !== 'letter' || letters !== 1) return 'placement';
      previous = 'stop';
      continue;
    } else {
      return 'characters';
    }

    const own = resolvedScripts(char);
    if (own === null) continue;
    if (own.size === 0) return 'characters';
    scripts = scripts === null ? own : intersect(scripts, own);
    if (scripts.size === 0) return 'mixed_script';
  }

  if (previous === 'none' || previous === 'separator') return 'placement';
  // Only script-neutral letters (modifier letters such as "ʻ" alone) say nothing about the word: not a name word.
  if (scripts === null) return 'characters';
  return null;
}

/** Why a normalised value of `minWords`+ name words is refused, or null. O(length · |NAME_SCRIPTS|). */
function nameRefusal(normalized: string, minWords: 1 | 2): NameRefusal | null {
  if (normalized === '') return 'blank';
  // Checked first, so the per-character work is bounded by the cap whatever the client sends.
  if (normalized.length > FULL_NAME_MAX_LENGTH) return 'too_long';
  const words = normalized.split(' ');
  for (const word of words) {
    const refusal = nameWordRefusal(word);
    if (refusal !== null) return refusal;
  }
  return words.length < minWords ? 'one_word' : null;
}

/**
 * The canonical form of a typed name: Unicode NFC (so "é" typed as e + accent and as one character compare and store the
 * same), every run of whitespace (any Unicode space, NBSP, tabs, newlines, the BOM) one ASCII space, trimmed. The database
 * CHECK users_full_name_canonical_check holds the stored value to this. Pure, O(length).
 */
export function normalizeFullName(value: string): string {
  return value.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

/**
 * Why a normalised full name is refused (D-013, B28.1), or null when it is acceptable: at most FULL_NAME_MAX_LENGTH
 * characters, at least two name words (nameWordRefusal), single spaces. Pure, O(length · |NAME_SCRIPTS|).
 */
export function fullNameRefusal(normalized: string): NameRefusal | null {
  return nameRefusal(normalized, 2);
}

/** Whether a normalised value is an acceptable full name (fullNameRefusal). The one test every full-name check uses. */
export function isValidFullName(normalized: string): boolean {
  return fullNameRefusal(normalized) === null;
}

/**
 * Why a normalised legacy name part (firstName or lastName, B28.1 F1) is refused, or null: one or more name words, at
 * most FULL_NAME_MAX_LENGTH. The joined "first last" must also pass isValidFullName (legacyFullName). Pure, O(length).
 */
export function namePartRefusal(normalized: string): NameRefusal | null {
  return nameRefusal(normalized, 1);
}

/** The full name a legacy sign-up stores: "first last" from the normalised parts. Pure, O(length). */
export function legacyFullName(firstName: string, lastName: string): string {
  return `${firstName} ${lastName}`;
}

/** The name columns a sign-up writes. */
export type SignupNameColumns = {
  fullName: string;
  /** Legacy display convenience only (see schema.prisma, User). Never an identity name. */
  firstName: string;
  /** Legacy display convenience only (see schema.prisma, User). Never an identity name. */
  lastName: string;
};

/**
 * The legacy first and last name derived from a validated, normalised full name: the first word, and every remaining
 * word. A display convenience for apps that read firstName/lastName; it says nothing about which word is a given name or
 * a surname (that is only known from the KYC record). Pure, O(length).
 */
export function signupNameFromFullName(fullName: string): SignupNameColumns {
  if (!isValidFullName(fullName)) {
    // SignupDto validates first; reaching this is a caller bug, never a customer error.
    throw new Error('signupNameFromFullName needs a validated full name');
  }
  const space = fullName.indexOf(' ');
  return {
    fullName,
    firstName: fullName.slice(0, space),
    lastName: fullName.slice(space + 1),
  };
}

/**
 * A legacy sign-up (firstName + lastName): each part normalised as a full name is, and fullName = "first last". The parts
 * are stored as sent (normalised), so a shipped app reads back exactly what it wrote. Pure, O(length).
 */
export function signupNameFromLegacyParts(
  firstName: string,
  lastName: string,
): SignupNameColumns {
  const first = normalizeFullName(firstName);
  const last = normalizeFullName(lastName);
  const fullName = legacyFullName(first, last);
  if (
    namePartRefusal(first) !== null ||
    namePartRefusal(last) !== null ||
    !isValidFullName(fullName)
  ) {
    // SignupDto validates both parts and the joined name; reaching this is a caller bug.
    throw new Error('signupNameFromLegacyParts needs validated parts');
  }
  return { fullName, firstName: first, lastName: last };
}
