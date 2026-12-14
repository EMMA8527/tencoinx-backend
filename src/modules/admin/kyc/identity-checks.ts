import { type KycHistory, Prisma, type UserProfile } from '@prisma/client';
import { STAFF_PROVIDER } from '../../../services/dojah/dojah.service';
import { maskFreeText } from '../shared/mask';

/**
 * Identity checks as an admin reads them, from the rows DojahService writes: our codes only. The message on a row can be
 * Dojah's own text, so it is never read here. Pure.
 */

export const KYC_STATUSES = [
  'REVIEW',
  'PROCESSING',
  'FAILED',
  'VERIFIED',
] as const;
export type KycCheckStatus = (typeof KYC_STATUSES)[number];
export type CheckOutcome = 'APPROVED' | 'FAILED' | 'REVIEW' | 'IN_PROGRESS';

/** The rows of kyc_histories that are identity checks; the others are phone numbers. */
export const CHECK_PROVIDERS = ['DOJAH', STAFF_PROVIDER];
export const CHECK_SELECT = {
  userId: true,
  provider: true,
  createdAt: true,
  verificationType: true,
  providerReferenceId: true,
  metaData: true,
} satisfies Prisma.KycHistorySelect;
type CheckRow = Pick<KycHistory, keyof typeof CHECK_SELECT>;

export type Check = {
  at: string;
  outcome: CheckOutcome;
  reasons: string[];
  reference: string | null;
  idType: string | null;
  byStaff: boolean;
};

type ProfileState = Pick<
  UserProfile,
  | 'identityVerified'
  | 'isUnderReview'
  | 'idVerificationIsProcessing'
  | 'kycStatus'
>;

/** Null: no check is open and none has ended (never tried, or a name correction cleared it). */
export function kycCheckStatus(profile: ProfileState): KycCheckStatus | null {
  if (profile.identityVerified) return 'VERIFIED';
  if (profile.isUnderReview) return 'REVIEW';
  if (profile.idVerificationIsProcessing) return 'PROCESSING';
  return profile.kycStatus === 'FAILED' ? 'FAILED' : null;
}

/** The same four as conditions on user_profiles p. They never overlap. */
export const KYC_STATUS_SQL: Record<KycCheckStatus, Prisma.Sql> = {
  VERIFIED: Prisma.sql`p.identity_verified`,
  REVIEW: Prisma.sql`(p.is_under_review AND NOT p.identity_verified)`,
  PROCESSING: Prisma.sql`(p.id_verification_is_processing AND NOT p.is_under_review AND NOT p.identity_verified)`,
  FAILED: Prisma.sql`(p.kyc_status = 'FAILED' AND NOT p.id_verification_is_processing AND NOT p.is_under_review AND NOT p.identity_verified)`,
};

const OUTCOMES: ReadonlyMap<unknown, CheckOutcome> = new Map([
  ['approved', 'APPROVED'],
  ['failed', 'FAILED'],
  ['review', 'REVIEW'],
  ['in_progress', 'IN_PROGRESS'],
]);
/** Rows written before the code was stored: Dojah's status word says the same (assessVerification). */
const FAILURES: ReadonlyMap<unknown, string> = new Map([
  ['failed', 'verification_failed'],
  ['abandoned', 'verification_abandoned'],
  ['completed', 'verification_rejected'],
]);
const CODE = /^[a-z_]{1,60}$/;
const codes = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).filter(
    (item): item is string => typeof item === 'string' && CODE.test(item),
  );

const metaOf = ({ metaData }: CheckRow): Prisma.JsonObject =>
  typeof metaData === 'object' && metaData !== null && !Array.isArray(metaData)
    ? metaData
    : {};

/**
 * One customer's checks, newest first, as they are given. A refusal by our staff also carries why the check was held, from
 * the result it ended. O(rows).
 */
export function readChecks(rows: readonly CheckRow[]): Check[] {
  const checks = rows.map((row): Check => {
    const meta = metaOf(row);
    const outcome = OUTCOMES.get(meta.outcome) ?? 'IN_PROGRESS';
    const failure =
      meta.failureReason ?? FAILURES.get(meta.verificationStatus) ?? null;
    return {
      at: row.createdAt.toISOString(),
      outcome,
      reasons: codes(
        outcome === 'REVIEW'
          ? meta.reviewReasons
          : outcome === 'FAILED'
            ? failure
            : outcome === 'APPROVED'
              ? meta.overridden
              : null,
      ),
      // The app gives Dojah the customer's id. Anything else (an email has been used) is masked.
      reference:
        row.providerReferenceId === null ||
        row.providerReferenceId === row.userId
          ? row.providerReferenceId
          : maskFreeText(row.providerReferenceId),
      idType: codes(meta.idType)[0] ?? codes(row.verificationType)[0] ?? null,
      byStaff: row.provider === STAFF_PROVIDER,
    };
  });
  return checks.map((check, index) => {
    if (!check.byStaff) return check;
    const held = checks
      .slice(index + 1)
      .find((older) => older.outcome === 'REVIEW');
    return held
      ? {
          ...check,
          reasons: [...check.reasons, ...held.reasons],
          idType: held.idType,
        }
      : check;
  });
}
