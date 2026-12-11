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
 * D-013: the full name as the sign-up form takes it. Length is counted after normalizeFullName, in UTF-16 code units
 * (what class-validator's MinLength/MaxLength count).
 */
export const FULL_NAME_MIN_LENGTH = 2;
export const FULL_NAME_MAX_LENGTH = 100;

/**
 * One name word: a letter, then letters and combining marks, with single hyphens or apostrophes (' or ’) between runs
 * ("Adébáyọ̀", "O'Neil", "Mary-Jane", "D’Angelo"). No digits, dots or other symbols.
 */
const NAME_WORD = String.raw`\p{L}[\p{L}\p{M}]*(?:['’-]\p{L}[\p{L}\p{M}]*)*`;

/**
 * At least two words, single spaces between them (the value is normalised first). Every quantifier is separated from the
 * next by a character it cannot match (a separator or a space), so matching is linear in the length: no backtracking blow-up.
 */
export const FULL_NAME_PATTERN = new RegExp(
  String.raw`^${NAME_WORD}(?: ${NAME_WORD})+$`,
  'u',
);

/**
 * The canonical form of a typed name: Unicode NFC (so "é" typed as e + accent and as one character compare and store the
 * same), every run of whitespace (any Unicode space, tabs, newlines) one space, trimmed. The database CHECK
 * users_full_name_canonical_check holds the stored value to this. Pure, O(length).
 */
export function normalizeFullName(value: string): string {
  return value.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

/** Whether a normalised value is an acceptable full name (length and FULL_NAME_PATTERN). Pure, O(length). */
export function isValidFullName(normalized: string): boolean {
  return (
    normalized.length >= FULL_NAME_MIN_LENGTH &&
    normalized.length <= FULL_NAME_MAX_LENGTH &&
    FULL_NAME_PATTERN.test(normalized)
  );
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
  const space = fullName.indexOf(' ');
  if (space <= 0 || space === fullName.length - 1) {
    // isValidFullName guarantees two words; reaching this is a caller bug, never a customer error.
    throw new Error(
      'signupNameFromFullName needs a validated full name of at least two words',
    );
  }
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
  if (!first || !last) {
    // The DTO refuses blank parts; reaching this is a caller bug.
    throw new Error('signupNameFromLegacyParts needs non-blank parts');
  }
  return { fullName: `${first} ${last}`, firstName: first, lastName: last };
}
