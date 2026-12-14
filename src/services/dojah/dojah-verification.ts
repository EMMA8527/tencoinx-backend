/**
 * Decides what a Dojah EasyOnboard verification proves (B72, D-009).
 *
 * Without an OTP step, the selfie-against-ID match and the liveness check are the only proof that the person owns the ID,
 * so approval needs every one of them, read from the record we fetched back from Dojah (never the webhook body):
 *  - Dojah's own outcome: `status === true` and `verification_status` "Completed";
 *  - the selfie step passed, with a selfie-to-ID match confidence at or above the threshold (and no explicit "no match");
 *  - a positive liveness signal (M1): `liveness_check === true`, or a liveness score at or above the threshold; every
 *    score Dojah sends must clear it, and any explicit `false` is a failure. No signal at all is `liveness_missing`;
 *  - an ID type and number;
 *  - the name on the government record (or the ID document) compatible with the customer's profile name.
 * Anything missing, unreadable or below a threshold is `review`, never `approved`. Field names Dojah has not documented
 * are read defensively: an unrecognised shape can only make a check fail.
 *
 * Pure: no I/O. O(size of the record) per call.
 */

import { comparableIdNumber } from '../../utils/identity-crypto';
import { identityCountryOf } from './dojah-identity-country';
import {
  type VerifiedName,
  verifiedNameFromParts,
} from '../../utils/name-match.util';

export type VerificationThresholds = {
  /** Minimum selfie-to-ID match confidence, 0-100. */
  selfieMatch: number;
  /** Minimum liveness score, 0-100. A score at or above it is a positive liveness signal; every score sent must clear it. */
  liveness: number;
};

export type ProfileName = {
  firstName: string;
  lastName: string;
  otherName: string | null;
};

/** Why an otherwise finished verification was held for a person to review. Codes only: no personal data. */
export type ReviewReason =
  | 'status_not_completed'
  | 'reference_mismatch'
  | 'selfie_step_missing'
  | 'selfie_step_failed'
  | 'selfie_match_missing'
  | 'selfie_match_unreadable'
  | 'selfie_match_rejected'
  | 'selfie_match_below_threshold'
  | 'liveness_failed'
  | 'liveness_unreadable'
  /** M1: no positive liveness signal (no `liveness_check: true` and no score): never approved, never failed outright. */
  | 'liveness_missing'
  | 'liveness_below_threshold'
  | 'id_type_missing'
  | 'id_number_missing'
  | 'id_step_failed'
  | 'government_check_failed'
  | 'record_name_missing'
  | 'profile_name_too_short'
  | 'name_mismatch'
  /** B86: another account already verified this ID type and number. Never names or hints at the other account. */
  | 'identity_in_use';

export type VerifiedIdentity = {
  /** Lower case, e.g. "bvn", "nin". */
  type: string;
  number: string;
  /** B26.2 (N1): the record's name with its middle name(s) kept, as Dojah returned the parts. */
  name: VerifiedName;
  dob: string | null;
  /** B226: the country that issued the ID (alpha-2), as far as the record proves it. Null never blocks the approval. */
  country: string | null;
  phone: string | null;
};

/** Why a verification failed outright, from Dojah's status. Codes only, for the audit log: never Dojah's own text (B209). */
export type FailureReason =
  | 'verification_failed'
  | 'verification_abandoned'
  /** Dojah completed the verification and its answer was no. */
  | 'verification_rejected'
  /** One of our staff looked at a result held for review, and refused it. */
  | 'refused_by_staff';

/** An identity that may be stored as the customer's. */
export type ApprovedIdentity = {
  outcome: 'approved';
  status: string;
  identity: VerifiedIdentity;
};

export type VerificationAssessment =
  | { outcome: 'in_progress'; status: string }
  | { outcome: 'failed'; status: string; reason: FailureReason }
  | { outcome: 'review'; status: string; reasons: ReviewReason[] }
  | (ApprovedIdentity & { selfieMatch: number; liveness: number | null });

type JsonRecord = Record<string, unknown>;

const IN_PROGRESS_STATUSES = new Set(['pending', 'ongoing']);
const FAILED_STATUSES: ReadonlyMap<string, FailureReason> = new Map([
  ['failed', 'verification_failed'],
  ['abandoned', 'verification_abandoned'],
]);
const MAX_ID_NUMBER_LENGTH = 64;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

/** Follows `keys` through nested objects; undefined as soon as a step is not an object. */
function at(root: unknown, ...keys: string[]): unknown {
  let current: unknown = root;
  for (const key of keys) {
    const record = asRecord(current);
    if (!record) return undefined;
    current = record[key];
  }
  return current;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    const found = text(value);
    if (found) return found;
  }
  return null;
}

/** A score field: absent (undefined/null), a finite number, or unreadable (anything else, e.g. "high", NaN). */
type Score =
  | { kind: 'absent' }
  | { kind: 'value'; value: number }
  | { kind: 'unreadable' };

function readScore(value: unknown): Score {
  if (value === undefined || value === null) return { kind: 'absent' };
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? { kind: 'value', value }
      : { kind: 'unreadable' };
  }
  if (typeof value === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(value)) {
    return { kind: 'value', value: Number(value) };
  }
  return { kind: 'unreadable' };
}

/**
 * Dojah's verification lookup answers EasyOnboard records unwrapped and other products under `entity`. Accept either;
 * null when the body is neither.
 */
export function extractVerificationRecord(body: unknown): JsonRecord | null {
  const root = asRecord(body);
  if (!root) return null;
  const entity = asRecord(root.entity);
  if (entity) return entity;
  const looksLikeRecord =
    'reference_id' in root || 'verification_status' in root || 'status' in root;
  return looksLikeRecord ? root : null;
}

/** The government records under `data.government_data.data`, keyed by ID type ("bvn", "nin", ...). */
function governmentRecords(record: JsonRecord): Map<string, JsonRecord> {
  const records = new Map<string, JsonRecord>();
  const byType = asRecord(at(record, 'data', 'government_data', 'data'));
  if (!byType) return records;
  for (const [key, value] of Object.entries(byType)) {
    const entry = asRecord(value);
    if (!entry) continue;
    records.set(key.toLowerCase(), asRecord(entry.entity) ?? entry);
  }
  return records;
}

/** The government record for the checked ID type; the only record when Dojah keys it differently; else null. */
function governmentRecordFor(
  record: JsonRecord,
  idType: string | null,
): JsonRecord | null {
  const records = governmentRecords(record);
  const byType = idType ? records.get(idType) : undefined;
  if (byType) return byType;
  if (records.size !== 1) return null;
  const [only] = [...records.values()];
  return only ?? null;
}

/** The ID Dojah checked: the (id_type, value) pair, else the (verification_type, verification_value) pair. Never mixed. */
function readIdentityId(record: JsonRecord): {
  type: string | null;
  number: string | null;
} {
  const idType = text(record.id_type);
  const idValue = text(record.value);
  if (idType && idValue) return { type: idType.toLowerCase(), number: idValue };
  const verificationType = text(record.verification_type);
  const verificationValue = text(record.verification_value);
  if (verificationType && verificationValue) {
    return { type: verificationType.toLowerCase(), number: verificationValue };
  }
  return {
    type: (idType ?? verificationType)?.toLowerCase() ?? null,
    number: idValue ?? verificationValue,
  };
}

type RecordName = { first: string; last: string; middle: string | null };

function nameFrom(source: JsonRecord | null): RecordName | null {
  if (!source) return null;
  const first = firstText(source.first_name, source.firstname);
  const last = firstText(source.last_name, source.surname, source.lastname);
  if (!first || !last) return null;
  return {
    first,
    last,
    middle: firstText(source.middle_name, source.middlename),
  };
}

/**
 * Name tokens: accents folded, lower case, split on anything that is not a letter, single letters (initials, with or
 * without a full stop: "S.", "O") dropped. O(length of the name).
 */
export function nameTokens(...parts: (string | null | undefined)[]): string[] {
  return parts
    .filter((part): part is string => typeof part === 'string')
    .join(' ')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((token) => token.length > 1);
}

/** Token -> how many times it occurs. O(tokens). */
function tokenCounts(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

/**
 * Same person by name, lenient on case, accents, order and extra names (e.g. a middle name on the record); strict on
 * anything else. The customer's tokens and the record's are MULTISETS (B28.1 F3): every name the customer gave must
 * appear on the record at least as many times as they gave it, and they must have given at least two names. So "Musa
 * Musa" matches a record "MUSA MUSA" and not "MUSA IBRAHIM"; a repeated name can never stand in for a missing one. A
 * nickname or a misspelling is not a match, so it goes to review rather than approval. O(p + r) with a count map over
 * the record's tokens.
 */
export function namesCompatible(
  profile: ProfileName,
  recordName: RecordName,
): 'match' | 'profile_too_short' | 'mismatch' {
  const profileTokens = nameTokens(
    profile.firstName,
    profile.otherName,
    profile.lastName,
  );
  if (profileTokens.length < 2) return 'profile_too_short';
  const recordCounts = tokenCounts(
    nameTokens(recordName.first, recordName.middle, recordName.last),
  );
  for (const [token, count] of tokenCounts(profileTokens)) {
    if ((recordCounts.get(token) ?? 0) < count) return 'mismatch';
  }
  return 'match';
}

/** The name comes from the government record, else the ID document; never from user_data, which the app pre-fills. */
function readRecordName(record: JsonRecord): {
  parts: RecordName;
  name: VerifiedName;
} | null {
  const parts =
    nameFrom(governmentRecordFor(record, readIdentityId(record).type)) ??
    nameFrom(asRecord(at(record, 'data', 'id', 'data', 'id_data')));
  const name =
    parts && verifiedNameFromParts(parts.first, parts.middle, parts.last);
  return parts && name ? { parts, name } : null;
}

/**
 * The name on the ID a record is about, read as assessVerification reads it; null without one, or when the record is another
 * customer's. `expectedReference`: the one it was asked for by.
 */
export function nameOfRecord(
  body: unknown,
  expectedReference: string,
): VerifiedName | null {
  const record = asRecord(body) ?? {};
  return isRecordOf(record, expectedReference)
    ? (readRecordName(record)?.name ?? null)
    : null;
}

/** A record that does not say whose it is passes: it was asked for by the reference. */
function isRecordOf(record: JsonRecord, expectedReference: string): boolean {
  const reference = text(record.reference_id);
  return !reference || reference === expectedReference;
}

function isUsableIdNumber(number: string | null): number is string {
  // B92: a "number" of punctuation alone names no ID, and would equal every other such one.
  return (
    number !== null &&
    number.length <= MAX_ID_NUMBER_LENGTH &&
    Boolean(comparableIdNumber(number))
  );
}

/**
 * The person a record names, whatever its checks say: null without an ID type, a usable number and a name. It proves
 * nothing by itself. assessVerification says whether the checks passed.
 */
export function identityOfRecord(body: unknown): VerifiedIdentity | null {
  const record = asRecord(body) ?? {};
  const id = readIdentityId(record);
  const named = readRecordName(record);
  if (!id.type || !isUsableIdNumber(id.number) || !named) return null;
  const idDocument = asRecord(at(record, 'data', 'id', 'data', 'id_data'));
  const source = governmentRecordFor(record, id.type) ?? idDocument ?? {};
  return {
    type: id.type,
    number: id.number,
    name: named.name,
    country: identityCountryOf(id.type, id.number, idDocument),
    dob: firstText(source.date_of_birth, source.dob, source.birthdate),
    phone: firstText(source.phone_number, source.telephoneno),
  };
}

/** The kind of ID a record is about, e.g. "bvn". */
export function idTypeOfRecord(body: unknown): string | null {
  return readIdentityId(asRecord(body) ?? {}).type;
}

/**
 * What tells one attempt of a customer from another. The app gives Dojah the customer's id as the reference every time, so
 * the reference does not. The photo's address (without its signature, which changes with every fetch) and the scores do.
 * Holds no ID number; the caller adds a keyed hash of it.
 */
export function attemptFacts(body: unknown): readonly unknown[] {
  const record = asRecord(body) ?? {};
  const selfie = at(record, 'data', 'selfie', 'data');
  const government = asRecord(
    governmentRecordFor(record, readIdentityId(record).type)
      ?.selfie_verification,
  );
  const photo = firstText(record.selfie_url, at(selfie, 'selfie_url'));
  return [
    photo && photo.split(/[?#]/)[0],
    at(selfie, 'match_score'),
    at(selfie, 'confidence'),
    at(selfie, 'match'),
    government?.confidence_value,
    at(selfie, 'liveness_check'),
    at(selfie, 'liveness_score'),
    at(selfie, 'liveness_probability'),
  ].map((fact) => fact ?? null);
}

/** The selfie-to-ID match: every confidence Dojah sends must clear the threshold, and none may say "no match". */
function assessSelfieMatch(
  record: JsonRecord,
  governmentRecord: JsonRecord | null,
  threshold: number,
  reasons: ReviewReason[],
): number | null {
  const selfieData = at(record, 'data', 'selfie', 'data');
  const governmentSelfie = asRecord(governmentRecord?.selfie_verification);
  const scores = [
    readScore(at(selfieData, 'match_score')),
    readScore(at(selfieData, 'confidence')),
    readScore(governmentSelfie?.confidence_value),
  ];
  const explicitMatches = [at(selfieData, 'match'), governmentSelfie?.match];

  if (explicitMatches.some((match) => match === false)) {
    reasons.push('selfie_match_rejected');
  }
  if (scores.some((score) => score.kind === 'unreadable')) {
    reasons.push('selfie_match_unreadable');
    return null;
  }
  const values = scores.flatMap((score) =>
    score.kind === 'value' ? [score.value] : [],
  );
  if (values.length === 0) {
    reasons.push('selfie_match_missing');
    return null;
  }
  const lowest = Math.min(...values);
  if (lowest < threshold) reasons.push('selfie_match_below_threshold');
  return lowest;
}

/**
 * Liveness (M1). Approval needs a positive signal: Dojah's `liveness_check === true`, or a liveness score at or above the
 * threshold. Anything weaker is a review reason, never an approval and never an outright failure:
 * - an explicit `false` (`liveness_check` or `liveness`): `liveness_failed`;
 * - a score that is not a number: `liveness_unreadable`; any score below the threshold: `liveness_below_threshold`;
 * - no signal at all (fields missing, null, or a non-boolean flag such as "true"): `liveness_missing`.
 * `liveness === true` is not taken as a pass: Dojah documents `liveness_check`, and an undocumented field may only make a
 * check fail. Returns the lowest score, or null when there is none.
 */
function assessLiveness(
  record: JsonRecord,
  threshold: number,
  reasons: ReviewReason[],
): number | null {
  const selfieData = at(record, 'data', 'selfie', 'data');
  const check = at(selfieData, 'liveness_check');
  const failed = check === false || at(selfieData, 'liveness') === false;
  if (failed) reasons.push('liveness_failed');

  const scores = [
    readScore(at(selfieData, 'liveness_score')),
    readScore(at(selfieData, 'liveness_probability')),
  ];
  if (scores.some((score) => score.kind === 'unreadable')) {
    reasons.push('liveness_unreadable');
    return null;
  }
  const values = scores.flatMap((score) =>
    score.kind === 'value' ? [score.value] : [],
  );
  if (values.length > 0) {
    const lowest = Math.min(...values);
    if (lowest < threshold) reasons.push('liveness_below_threshold');
    return lowest;
  }
  if (!failed && check !== true) reasons.push('liveness_missing');
  return null;
}

/**
 * The decision for one verification record. `expectedReference` is the reference we looked it up by; a record that names
 * a different one is held for review.
 */
export function assessVerification(
  body: unknown,
  profile: ProfileName,
  thresholds: VerificationThresholds,
  expectedReference: string,
): VerificationAssessment {
  const record = asRecord(body) ?? {};
  const status = (text(record.verification_status) ?? '').toLowerCase();

  if (IN_PROGRESS_STATUSES.has(status))
    return { outcome: 'in_progress', status };
  const failure = FAILED_STATUSES.get(status);
  if (failure) return { outcome: 'failed', status, reason: failure };
  // Dojah finished and said no.
  if (record.status === false && status === 'completed') {
    return { outcome: 'failed', status, reason: 'verification_rejected' };
  }

  const reasons: ReviewReason[] = [];
  if (record.status !== true || status !== 'completed') {
    reasons.push('status_not_completed');
  }
  if (!isRecordOf(record, expectedReference)) {
    reasons.push('reference_mismatch');
  }

  const selfieStep = asRecord(at(record, 'data', 'selfie'));
  if (!selfieStep) reasons.push('selfie_step_missing');
  else if (selfieStep.status !== true) reasons.push('selfie_step_failed');

  const id = readIdentityId(record);
  if (!id.type) reasons.push('id_type_missing');
  if (!isUsableIdNumber(id.number)) reasons.push('id_number_missing');
  if (at(record, 'data', 'id', 'status') === false) {
    reasons.push('id_step_failed');
  }
  if (at(record, 'data', 'government_data', 'status') === false) {
    reasons.push('government_check_failed');
  }

  const governmentRecord = governmentRecordFor(record, id.type);

  const selfieMatch = assessSelfieMatch(
    record,
    governmentRecord,
    thresholds.selfieMatch,
    reasons,
  );
  const liveness = assessLiveness(record, thresholds.liveness, reasons);

  const named = readRecordName(record);
  if (!named) {
    reasons.push('record_name_missing');
  } else {
    const names = namesCompatible(profile, named.parts);
    if (names === 'profile_too_short') reasons.push('profile_name_too_short');
    if (names === 'mismatch') reasons.push('name_mismatch');
  }

  const identity = identityOfRecord(record);
  if (reasons.length > 0 || selfieMatch === null || !identity) {
    return { outcome: 'review', status, reasons };
  }
  return { outcome: 'approved', status, selfieMatch, liveness, identity };
}
