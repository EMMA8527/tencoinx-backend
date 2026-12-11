import type { Prisma } from '@prisma/client';
import type { ReviewReason } from '../../services/dojah/dojah-verification';
import { readStoredVerifiedName } from '../../utils/name-match.util';
import type { VerifiedIdentityColumns } from '../../utils/verified-name.util';

/**
 * D-019 C, B28.2 N4: when may the customer correct their typed full name, and what does the correction undo.
 *
 * The KYC state lives on the profile (identityVerified, idVerificationIsProcessing, isUnderReview; only the Dojah webhook
 * writes them) and, for why a result was held, on the latest DOJAH kyc_histories row (metaData.outcome and
 * metaData.reviewReasons, dojah.service.ts). Pure; no I/O. O(r) for r review reasons.
 */

/** Review reasons a name correction can resolve: the typed name, not the person or the document, was the problem. */
const NAME_REVIEW_REASON_LIST = [
  'name_mismatch',
  'profile_name_too_short',
] as const satisfies readonly ReviewReason[];
export const NAME_REVIEW_REASONS: ReadonlySet<string> = new Set<string>(
  NAME_REVIEW_REASON_LIST,
);

/**
 * B28.2 N4: an attempt reported in progress (Dojah's `pending`/`ongoing`) with no later result for this long is treated
 * as abandoned, so the name can be corrected. If the final webhook arrives afterwards it is judged against the name as
 * it stands then (B190), under the same profile lock.
 */
export const KYC_IN_PROGRESS_STALE_MS = 30 * 60 * 1000;

/** What the latest DOJAH history row says, read from its JSON (readLatestKycAttempt). */
export type LatestKycAttempt =
  | {
      readonly outcome: 'review';
      readonly reasons: readonly string[];
      readonly recordedAt: Date;
    }
  | { readonly outcome: 'in_progress'; readonly recordedAt: Date }
  | { readonly outcome: 'other'; readonly recordedAt: Date };

export type NameEditProfile = VerifiedIdentityColumns & {
  idVerificationIsProcessing: boolean;
  isUnderReview: boolean;
};

export type NameEditDecision =
  /** Nothing in the way: edit. */
  | { readonly kind: 'allowed' }
  /** Edit, and clear the review held only for the name, so the customer can verify again. */
  | { readonly kind: 'clear_name_review'; readonly reasons: readonly string[] }
  /** Edit, and clear an in-progress attempt that has had no result for KYC_IN_PROGRESS_STALE_MS. */
  | { readonly kind: 'clear_stale_attempt'; readonly since: Date }
  | { readonly kind: 'refused_verified' }
  | { readonly kind: 'refused_pending' };

/**
 * The one rule (the PATCH checks it under the profile lock; /user/me shows it as nameEditable):
 * - a verified identity (the flag, or any stored KYC name) locks the name for good;
 * - no attempt open (not processing, not under review): editable;
 * - the latest result is a review whose reasons are ALL name reasons (NAME_REVIEW_REASONS, at least one): editable, and
 *   the edit clears the review;
 * - the latest report is in progress and older than KYC_IN_PROGRESS_STALE_MS: editable, and the edit clears it;
 * - anything else (an attempt in progress, a review for any other reason, open flags with no Dojah history): refused.
 */
export function decideNameEdit(
  profile: NameEditProfile,
  latest: LatestKycAttempt | null,
  now: Date,
): NameEditDecision {
  if (
    profile.identityVerified ||
    readStoredVerifiedName(profile).kind !== 'none'
  ) {
    return { kind: 'refused_verified' };
  }
  if (!profile.idVerificationIsProcessing && !profile.isUnderReview) {
    return { kind: 'allowed' };
  }
  if (latest === null) return { kind: 'refused_pending' };
  switch (latest.outcome) {
    case 'review':
      return profile.isUnderReview &&
        latest.reasons.length > 0 &&
        latest.reasons.every((reason) => NAME_REVIEW_REASONS.has(reason))
        ? { kind: 'clear_name_review', reasons: latest.reasons }
        : { kind: 'refused_pending' };
    case 'in_progress':
      return now.getTime() - latest.recordedAt.getTime() >=
        KYC_IN_PROGRESS_STALE_MS
        ? { kind: 'clear_stale_attempt', since: latest.recordedAt }
        : { kind: 'refused_pending' };
    case 'other':
      return { kind: 'refused_pending' };
    default: {
      const unreachable: never = latest;
      return unreachable;
    }
  }
}

/** Whether a decision lets the edit through (nameEditable on /user/me). */
export function isNameEditAllowed(decision: NameEditDecision): boolean {
  return (
    decision.kind !== 'refused_verified' && decision.kind !== 'refused_pending'
  );
}

function jsonObject(value: Prisma.JsonValue | null): Prisma.JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : null;
}

/**
 * The latest DOJAH history row as a LatestKycAttempt. Only the codes are read, never the record. A review row whose
 * reasons are missing or not all strings reads as a review with no reasons, which decideNameEdit refuses (fail closed).
 */
export function readLatestKycAttempt(
  row: { metaData: Prisma.JsonValue | null; createdAt: Date } | null,
): LatestKycAttempt | null {
  if (row === null) return null;
  const meta = jsonObject(row.metaData);
  const outcome = meta?.outcome;
  if (outcome === 'review') {
    const raw = meta?.reviewReasons;
    const reasons =
      Array.isArray(raw) && raw.every((r): r is string => typeof r === 'string')
        ? raw
        : [];
    return { outcome: 'review', reasons, recordedAt: row.createdAt };
  }
  if (outcome === 'in_progress') {
    return { outcome: 'in_progress', recordedAt: row.createdAt };
  }
  return { outcome: 'other', recordedAt: row.createdAt };
}

/** Prisma args for the latest DOJAH history row of a customer (index kyc_histories(user_id, created_at)). */
export function latestDojahAttemptQuery(userId: string) {
  return {
    where: { userId, provider: 'DOJAH' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { metaData: true, createdAt: true },
  } satisfies Prisma.KycHistoryFindFirstArgs;
}
