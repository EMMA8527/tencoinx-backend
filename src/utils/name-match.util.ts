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
 * Non-Latin scripts produce no tokens, so such a name never matches anything (fail closed). Pure, O(length).
 */
export function nameTokens(name: string | null | undefined): string[] {
  return (name ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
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
 *   B. L ... F   (surname first, reversed)
 *   C. L F ...   (surname, given name, then the rest; the common Nigerian bank layout, "OKAFOR TUNDE ADEWALE")
 * with F and L each a contiguous run at its fixed place, and every other token ("...") one of the KYC middle names: a
 * sub-multiset of M. So middle names may be missing or reordered, but never added. A word that is not a KYC middle name
 * (a relative's name, a business word: "DOE JOHN VENTURES", "John Doe Ventures", a different middle name) is refused,
 * and so is a dropped first or last name. Case, accents, commas and other punctuation never matter (nameTokens). A
 * verified name whose first or last name has no Latin letters or digits, and an empty candidate, never match.
 *
 * Why the old "one middle token more or less" allowance is gone (B26.1 -> B26.2): it existed only because the stored KYC
 * name had lost its middle names, so the bank's middle name could not be checked. With the middle names stored, an
 * extra word is a different name, and "missing" is already covered by the sub-multiset rule.
 *
 * Pure. O(c + f + m + l) for c candidate tokens: three layouts, each a prefix/suffix comparison and one counting pass.
 */
export function namesMatch(verified: VerifiedName, candidate: string): boolean {
  const f = nameTokens(verified.first);
  const l = nameTokens(verified.last);
  if (f.length === 0 || l.length === 0) return false;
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
    [l, f], // B
    [[...l, ...f], null], // C
  ];
  return layouts.some(([head, tail]) => {
    if (!hasRunAt(c, 0, head)) return false;
    const end = tail ? n - tail.length : n;
    if (tail && (end < head.length || !hasRunAt(c, end, tail))) return false;
    return isSubMultiset(c.slice(head.length, end), middles);
  });
}
