/**
 * B26 F4 / B110: the one rule for "is this bank account in the customer's verified (KYC) name". Used for crypto sales
 * (the stored payout account, and the name Quidax resolves) and for fiat payout accounts (when one is added, and again
 * when a bank withdrawal is made to it). Pure; never logs.
 */

/** The refusal for a bank account whose name is not the customer's verified name (fiat payout accounts, B110). */
export const BANK_ACCOUNT_NAME_MISMATCH =
  'The name on this bank account does not match your verified name. Use an account in your own name.';

/**
 * A name as comparable tokens: Unicode NFKD with the combining marks removed ("Adébáyọ̀" -> "adebayo"), lower case, every
 * run of non-alphanumerics a separator ("O'Neil-Ade" -> "o", "neil", "ade"). Non-Latin scripts produce no tokens, so
 * such a name never matches anything (fail closed). Pure, O(length).
 */
export function nameTokens(name: string): string[] {
  return name
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * The customer Quidax compares the payout account against, from the verified name ("First Last" as Dojah reported it):
 * the first word is the first name, the rest the last name. Null when the name has fewer than two words.
 */
export function splitVerifiedName(
  name: string | null | undefined,
): { firstName: string; lastName: string } | null {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return null;
  return { firstName: words[0], lastName: words.slice(1).join(' ') };
}

/** Multiset symmetric difference size of two token lists. O(a + b) with a count map. */
function tokenDifference(a: readonly string[], b: readonly string[]): number {
  const counts = new Map<string, number>();
  for (const token of a) counts.set(token, (counts.get(token) ?? 0) + 1);
  let onlyInB = 0;
  for (const token of b) {
    const left = counts.get(token) ?? 0;
    if (left === 0) onlyInB += 1;
    else counts.set(token, left - 1);
  }
  let onlyInA = 0;
  for (const left of counts.values()) onlyInA += left;
  return onlyInA + onlyInB;
}

/**
 * Whether `candidate` (a bank account's name, as a bank or Quidax resolved it) is the customer's `verified` (KYC) name.
 * Banks write names in different orders, so the rule is positional rather than a bag of words:
 *
 * Let the verified tokens be F M1..Mk L (F the first name, L the last token of the last name, M the middle tokens;
 * at least two tokens). The candidate matches when it has at least two tokens and is laid out as one of:
 *   A. F  ... L   (given name first)          middle = the tokens between
 *   B. L  ... F   (surname first, reversed)   middle = the tokens between
 *   C. L  F  ...  (surname first, then given) middle = the tokens after F; here the middle may only DROP tokens,
 *                                              never add one, because a trailing extra word is how a business name
 *                                              looks ("DOE JOHN VENTURES")
 * and the candidate's middle differs from M1..Mk by at most one token (multiset), so one middle name more or less is
 * fine. Both F and L are always required at a fixed end: a dropped first name ("Adewale Okafor" for "Tunde Adewale
 * Okafor") and a business suffix or prefix ("John Doe Ventures", "Ventures John Doe") never match. Case, accents and
 * punctuation never matter (nameTokens). Empty names, one-word names and non-Latin names never match.
 *
 * Pure, O(n) in the number of tokens.
 */
export function namesMatch(verified: string, candidate: string): boolean {
  const v = nameTokens(verified);
  const c = nameTokens(candidate);
  if (v.length < 2 || c.length < 2) return false;
  const first = v[0];
  const last = v[v.length - 1];
  const middle = v.slice(1, -1);
  const n = c.length;

  // A and B: both ends pinned, the middle may differ by one token either way.
  if (
    ((c[0] === first && c[n - 1] === last) ||
      (c[0] === last && c[n - 1] === first)) &&
    tokenDifference(middle, c.slice(1, -1)) <= 1
  ) {
    return true;
  }
  // C: surname, given name, then middle names, of which at most one may be missing and none added.
  if (c[0] === last && c[1] === first) {
    const trailing = c.slice(2);
    return (
      trailing.length <= middle.length && tokenDifference(middle, trailing) <= 1
    );
  }
  return false;
}
