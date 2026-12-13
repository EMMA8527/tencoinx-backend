/**
 * B26 F4 / B110 / B26.2 N1: the one rule for "is this bank account in the customer's verified (KYC) name". Used for
 * crypto sales (the stored payout account, and the name Quidax resolves) and for fiat payout accounts (when one is
 * added, and again when a bank withdrawal is made to it). Pure; never logs.
 *
 * The verified name is kept as Dojah's government record gives it: a first name, optional middle name(s) and a last
 * name (D-013: the product shows one full name; the parts exist because matching, and providers that want a first and
 * last name, must know which word is which, and a display string cannot say that).
 */

/** The refusal for a bank account whose name is not the customer's verified name (fiat payout accounts, B110). */
export const BANK_ACCOUNT_NAME_MISMATCH =
  'The name on this bank account does not match your verified name. Use an account in your own name.';

/** The refusal when a stored verified name cannot be read (StoredVerifiedName 'unreadable'): fail closed, to support. */
export const VERIFIED_NAME_UNREADABLE =
  'We could not read your verified name. Please contact support.';

/**
 * The customer's verified (KYC) name. Build one only with verifiedNameFromParts or readStoredVerifiedName, so that
 * `full` is always exactly the parts joined by single spaces (the database CHECK
 * user_profiles_verified_name_parts_check holds the stored copy to the same rule).
 */
export type VerifiedName = {
  /** The display name: first, middle (when there is one), last, single-spaced. */
  readonly full: string;
  readonly first: string;
  /** Every middle name, as one string ("Adewale Oluwaseun"), or null when the record has none. */
  readonly middle: string | null;
  readonly last: string;
};

/** Trimmed, with every run of whitespace one space; null when nothing is left. */
function namePart(value: string | null | undefined): string | null {
  const part = (value ?? '').trim().replace(/\s+/g, ' ');
  return part === '' ? null : part;
}

/** A verified name from the government record's parts; null when the first or last name is missing or blank. O(length). */
export function verifiedNameFromParts(
  first: string | null | undefined,
  middle: string | null | undefined,
  last: string | null | undefined,
): VerifiedName | null {
  const f = namePart(first);
  const l = namePart(last);
  if (!f || !l) return null;
  const m = namePart(middle);
  return {
    full: [f, m, l].filter(Boolean).join(' '),
    first: f,
    middle: m,
    last: l,
  };
}

/** The stored KYC name columns (user_profiles), as every reader selects them. */
export type StoredVerifiedNameColumns = {
  identityVerifiedName: string | null;
  identityVerifiedFirstName: string | null;
  identityVerifiedMiddleName: string | null;
  identityVerifiedLastName: string | null;
};

/** Prisma `select` for StoredVerifiedNameColumns. */
export const STORED_VERIFIED_NAME_SELECT = {
  identityVerifiedName: true,
  identityVerifiedFirstName: true,
  identityVerifiedMiddleName: true,
  identityVerifiedLastName: true,
} as const;

export type StoredVerifiedName =
  /** No verified name at all: the customer has not verified their identity (or was approved without one, B118). */
  | { kind: 'none' }
  | { kind: 'ok'; name: VerifiedName }
  /**
   * A display name without readable parts, or parts that do not rebuild it. The database CHECK makes this impossible;
   * if it ever happens, every check fails closed (refused, logged, never matched against a guessed split).
   */
  | { kind: 'unreadable' };

/** Reads the stored KYC name. Never splits the display string. O(length). */
export function readStoredVerifiedName(
  row: StoredVerifiedNameColumns | null | undefined,
): StoredVerifiedName {
  if (!row) return { kind: 'none' };
  const display = namePart(row.identityVerifiedName);
  const parts = verifiedNameFromParts(
    row.identityVerifiedFirstName,
    row.identityVerifiedMiddleName,
    row.identityVerifiedLastName,
  );
  if (!display && !parts) {
    const anyPart =
      row.identityVerifiedFirstName ??
      row.identityVerifiedMiddleName ??
      row.identityVerifiedLastName;
    return anyPart === null ? { kind: 'none' } : { kind: 'unreadable' };
  }
  if (!display || !parts || parts.full !== display) {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', name: parts };
}

/**
 * B28.1 F5: the verified (KYC) display name to show next to a typed name (first, middle, last, single-spaced), or null
 * when there is none. A stored name that cannot be read is null here too: this is display only, and every payout check
 * refuses it on its own (requireVerifiedName). O(length).
 */
export function verifiedDisplayName(
  row: StoredVerifiedNameColumns | null | undefined,
): string | null {
  const stored = readStoredVerifiedName(row);
  return stored.kind === 'ok' ? stored.name.full : null;
}

/**
 * D-020 (B28.2 N3, B183): whether another member's VERIFIED (legal) name is masked: on find-recipient and on saved
 * beneficiaries. /user/me (the caller's own name) always shows it in full.
 */
export const MASK_RECIPIENT_VERIFIED_NAME = true;

/**
 * D-020 (B192): whether find-recipient masks the name the recipient TYPED (firstName, lastName, otherName and
 * displayName): the first word in full, every other word its initial plus "***". The full typed name is shown only once
 * money has moved between the two: the send result, history, notifications and the beneficiary a completed send saves.
 */
export const MASK_RECIPIENT_TYPED_NAME = true;

/** What replaces all but the initial of a masked word. */
const NAME_MASK = '***';

/**
 * B28.2 N3: a verified name as another member may see it: the first word in full, then the initial of every remaining
 * word followed by "***": "Tunde Adewale Okafor" -> "Tunde A*** O***". A record's first name of several words keeps only
 * the first (D-020): "Mary Ann | Okafor" -> "Mary A*** O***". Pure, O(length).
 */
export function maskVerifiedName(name: VerifiedName): string {
  return [
    maskAfterFirstWord(name.first),
    ...maskedWords(name.middle),
    ...maskedWords(name.last),
  ].join(' ');
}

/** The words of `part`, split on any whitespace, empty ones dropped. Pure, O(length). */
function wordsOf(part: string | null): string[] {
  return part === null ? [] : part.split(/\s+/u).filter((word) => word !== '');
}

/** A word as its initial plus NAME_MASK. The initial is a whole code point, never half of one outside the BMP. O(1). */
function maskWord(word: string): string {
  return `${String.fromCodePoint(word.codePointAt(0) ?? 0)}${NAME_MASK}`;
}

/** Every word of `part` masked (maskWord). Pure, O(length). */
function maskedWords(part: string | null): string[] {
  return wordsOf(part).map(maskWord);
}

/** The first word of `part` whole, every later one masked: "Ada Grace" -> "Ada G***". Pure, O(length). */
function maskAfterFirstWord(part: string): string {
  return wordsOf(part)
    .map((word, index) => (index === 0 ? word : maskWord(word)))
    .join(' ');
}

/**
 * B28.2 N3, D-020: ANOTHER member's verified display name (find-recipient, beneficiaries): masked unless
 * MASK_RECIPIENT_VERIFIED_NAME is off; null when there is none or it cannot be read. O(length).
 */
export function recipientVerifiedName(
  row: StoredVerifiedNameColumns | null | undefined,
): string | null {
  const stored = readStoredVerifiedName(row);
  if (stored.kind !== 'ok') return null;
  return MASK_RECIPIENT_VERIFIED_NAME
    ? maskVerifiedName(stored.name)
    : stored.name.full;
}

/** The columns an approved verification writes (Dojah), from the parts. The display string is derived, never typed. */
export function verifiedNameColumns(
  name: VerifiedName,
): StoredVerifiedNameColumns {
  return {
    identityVerifiedName: name.full,
    identityVerifiedFirstName: name.first,
    identityVerifiedMiddleName: name.middle,
    identityVerifiedLastName: name.last,
  };
}

/**
 * A name as comparable tokens: Unicode NFKD with the combining marks removed ("Adébáyọ̀" -> "adebayo"), lower case, every
 * run of non-alphanumerics a separator ("O'Neil-Ade" -> "o", "neil", "ade"; "OKAFOR, TUNDE" -> "okafor", "tunde").
 * Non-Latin scripts produce no tokens: a verified name without Latin first and last names never matches, and a candidate
 * with a non-Latin word is refused outright (hasWordWithoutLatinToken). Pure, O(length).
 */
export function nameTokens(name: string | null | undefined): string[] {
  return (name ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * B26.3 F3: whether `name` has a word that contains letters but yields no Latin token ("OKAFOR TUNDE ВЕНЧУРС",
 * "OKAFOR,TUNDE,ВЕНЧУРС"). nameTokens drops such a word silently, so a candidate carrying it could otherwise match on
 * its Latin words alone; it is a word the rule cannot read, so the match is refused (fail closed). A word is a run of
 * letters, marks and digits: spaces, commas, hyphens and any other separator split words, as in nameTokens.
 *
 * Not covered, by design of the token rule: one word mixing scripts ("TUNDEВЕНЧУРС") still yields its Latin part.
 * Pure, O(length).
 */
function hasWordWithoutLatinToken(name: string): boolean {
  for (const word of name.split(/[^\p{L}\p{M}\p{N}]+/u)) {
    if (/\p{L}/u.test(word) && nameTokens(word).length === 0) return true;
  }
  return false;
}

/** Whether `tokens` starts at `offset` with exactly `run`. O(run). */
function hasRunAt(
  tokens: readonly string[],
  offset: number,
  run: readonly string[],
): boolean {
  if (offset < 0 || offset + run.length > tokens.length) return false;
  return run.every((token, i) => tokens[offset + i] === token);
}

/** Whether `tokens` is a sub-multiset of the multiset `pool` (token -> count). O(tokens). */
function isSubMultiset(
  tokens: readonly string[],
  pool: ReadonlyMap<string, number>,
): boolean {
  const used = new Map<string, number>();
  for (const token of tokens) {
    const count = (used.get(token) ?? 0) + 1;
    if (count > (pool.get(token) ?? 0)) return false;
    used.set(token, count);
  }
  return true;
}

/**
 * Whether `candidate` (a bank account's name, as a bank or Quidax resolved it) is the customer's `verified` (KYC) name.
 *
 * Let F, M and L be the tokens of the verified first, middle and last names (M a multiset, possibly empty). The candidate
 * matches when it is laid out as one of
 *   A. F ... L   (given name first)
 *   C. L F ...   (surname, given name, then the rest; the common Nigerian bank layout, "OKAFOR TUNDE ADEWALE")
 * with F and L each a contiguous run at its fixed place, and every other token ("...") one of the KYC middle names: a
 * sub-multiset of M. So middle names may be missing or reordered, but never added. A word that is not a KYC middle name
 * (a relative's name, a business word: "DOE JOHN VENTURES", "John Doe Ventures", a different middle name) is refused,
 * and so is a dropped first or last name. Case, accents, commas and other punctuation never matter (nameTokens). A
 * verified name whose first or last name has no Latin letters or digits, an empty candidate, and a candidate with a word
 * that has letters but no Latin token (B26.3 F3) never match.
 *
 * Why there is no "L ... F" layout (B26.3 F1): with middle names between the surname and the given name it reads a
 * parent's account as the child's. KYC Tunde | Adewale | Okafor and the father's bank name "OKAFOR ADEWALE TUNDE"
 * (Adewale | Tunde | Okafor, printed L F M) would match as L M F, and the reverse holds for the father. "L F" with nothing
 * between is layout C. A bank that prints SURNAME MIDDLE FIRST is therefore refused: fail closed by choice (B128).
 *
 * Why the old "one middle token more or less" allowance is gone (B26.1 -> B26.2): it existed only because the stored KYC
 * name had lost its middle names, so the bank's middle name could not be checked. With the middle names stored, an
 * extra word is a different name, and "missing" is already covered by the sub-multiset rule.
 *
 * What no rule can catch (FINDINGS B133): a stranger with the same first and last name whose bank omits the middle name.
 *
 * Pure. O(c + f + m + l) for c candidate tokens: two layouts, each a prefix/suffix comparison and one counting pass, and
 * one scan of the candidate for unreadable words.
 */
export function namesMatch(verified: VerifiedName, candidate: string): boolean {
  const f = nameTokens(verified.first);
  const l = nameTokens(verified.last);
  if (f.length === 0 || l.length === 0) return false;
  if (hasWordWithoutLatinToken(candidate)) return false;
  const c = nameTokens(candidate);
  const n = c.length;
  if (n < f.length + l.length) return false;

  const middles = new Map<string, number>();
  for (const token of nameTokens(verified.middle)) {
    middles.set(token, (middles.get(token) ?? 0) + 1);
  }

  // [the run at the start, the run at the end or null, the tokens left over]
  const layouts: readonly [readonly string[], readonly string[] | null][] = [
    [f, l], // A
    [[...l, ...f], null], // C
  ];
  return layouts.some(([head, tail]) => {
    if (!hasRunAt(c, 0, head)) return false;
    const end = tail ? n - tail.length : n;
    if (tail && (end < head.length || !hasRunAt(c, end, tail))) return false;
    return isSubMultiset(c.slice(head.length, end), middles);
  });
}

/** The typed name columns on users (D-013 parts; otherName is legacy). */
export type TypedNameColumns = {
  firstName: string | null;
  lastName: string | null;
  otherName: string | null;
};

/** The typed name as find-recipient returns it for another member (B192). */
export type RecipientTypedName = TypedNameColumns & {
  /**
   * B28.3 (additive): the name a send screen should show, "first other last" (formatUserName's order), masked exactly
   * when MASK_RECIPIENT_TYPED_NAME is on; null when no part is set.
   */
  displayName: string | null;
};

/**
 * B192, D-020: the typed name for a lookup of ANOTHER member. With MASK_RECIPIENT_TYPED_NAME on, only the first word of
 * firstName stays whole (a legacy sign-up may hold several there); every other word of the three parts becomes its
 * initial plus "***" ("Tunde", "O***"; displayName "Tunde O***"). Off: the columns as stored. Pure, O(length).
 */
export function recipientTypedName(row: TypedNameColumns): RecipientTypedName {
  const shown = MASK_RECIPIENT_TYPED_NAME
    ? maskTypedName(row)
    : {
        firstName: row.firstName,
        lastName: row.lastName,
        otherName: row.otherName,
      };
  return { ...shown, displayName: typedDisplayName(shown) };
}

/**
 * B197 (B28.3): the typed name masked as another member may see it ("Tunde O***"), whatever the switch says: for texts
 * that name a counterparty (audit descriptions). Null when no part is set. Pure, O(length).
 */
export function maskedTypedDisplayName(row: TypedNameColumns): string | null {
  return typedDisplayName(maskTypedName(row));
}

/** The first word of firstName whole, every other word of the three parts masked; null stays null. O(length). */
function maskTypedName(row: TypedNameColumns): TypedNameColumns {
  const masked = (part: string | null): string | null =>
    part === null ? null : maskedWords(part).join(' ');
  return {
    firstName:
      row.firstName === null ? null : maskAfterFirstWord(row.firstName),
    lastName: masked(row.lastName),
    otherName: masked(row.otherName),
  };
}

/** "first other last" (formatUserName's order), blank parts left out; null when nothing is left. O(length). */
function typedDisplayName(row: TypedNameColumns): string | null {
  const shown = [row.firstName, row.otherName, row.lastName]
    .map((part) => part?.trim() ?? '')
    .filter((part) => part !== '')
    .join(' ');
  return shown === '' ? null : shown;
}
