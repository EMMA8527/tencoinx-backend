import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { lockProfileRow } from '../../utils/row-locks.util';
import {
  getLivenessThreshold,
  getSelfieMatchThreshold,
} from '../../modules/kyc/constants/kyc.constants';
import { IdentityVault } from '../identity-vault/identity-vault.service';
import type { VerifiedName } from '../../utils/name-match.util';
import { DojahService } from './dojah.service';
import {
  assessVerification,
  identityOfRecord,
  nameOfRecord,
  type ReviewReason,
  type VerifiedIdentity,
} from './dojah-verification';
import type { DojahVerificationRecord } from './dojah.types';

/**
 * Whether two of our staff may approve a verification held for this reason (D-034). They may settle a doubt: a name written
 * another way, a score that is low, missing or cannot be read. They may not overrule an answer of "no", nor supply what the
 * record does not have, nor give one ID to two accounts.
 */
const STAFF_MAY_SETTLE: Record<ReviewReason, boolean> = {
  name_mismatch: true,
  profile_name_too_short: true,
  selfie_match_below_threshold: true,
  selfie_match_missing: true,
  selfie_match_unreadable: true,
  liveness_below_threshold: true,
  liveness_missing: true,
  liveness_unreadable: true,
  // Dojah did not finish, or its record is another attempt's.
  status_not_completed: false,
  reference_mismatch: false,
  // A step that was not done, or that Dojah says failed.
  selfie_step_missing: false,
  selfie_step_failed: false,
  selfie_match_rejected: false,
  liveness_failed: false,
  id_step_failed: false,
  government_check_failed: false,
  // Nothing to store as the customer's identity.
  id_type_missing: false,
  id_number_missing: false,
  record_name_missing: false,
  identity_in_use: false,
};

/** The reasons among `reasons` that nobody may approve. One we do not know counts as such. O(reasons). */
export function unapprovableReasons(reasons: readonly string[]): string[] {
  return reasons.filter(
    (reason) =>
      !Object.hasOwn(STAFF_MAY_SETTLE, reason) ||
      !STAFF_MAY_SETTLE[reason as ReviewReason],
  );
}

/** Dojah's record of a held customer, as just fetched. */
export type HeldRecord = {
  readonly reference: string;
  readonly record: DojahVerificationRecord;
};

export type HeldJudgement =
  /** Not under review (any more), or the account was closed. */
  | { readonly kind: 'not-held' }
  /** Dojah's record no longer ends in a review a person could settle. */
  | {
      readonly kind: 'not-finished';
      readonly outcome: 'failed' | 'in_progress';
    }
  | {
      readonly kind: 'held';
      /** Empty when Dojah's record passes every check now. */
      readonly reasons: readonly ReviewReason[];
      readonly unapprovable: readonly string[];
      readonly identity: VerifiedIdentity | null;
      /** DojahService.attemptDigest of what was judged. */
      readonly attempt: string | null;
      readonly profile: {
        readonly kycLevel: number;
        readonly fiatCurrencyConfigId: string | null;
      };
    };

const isHeld = (profile: {
  identityVerified: boolean;
  isUnderReview: boolean;
}): boolean => profile.isUnderReview && !profile.identityVerified;

/** Verifications held for a person, decided by our staff. The webhook's rules and records, not copies of them. */
@Injectable()
export class HeldVerifications {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dojah: DojahService,
    private readonly vault: IdentityVault,
  ) {}

  /**
   * Asks Dojah for the record of the customer's last result, by the reference that result was looked up by. Call it outside
   * any transaction. Null when the customer has no result. Throws a 503 when Dojah gives no clear answer.
   */
  async fetch(userId: string): Promise<HeldRecord | null> {
    const latest = await this.prisma.kycHistory.findFirst({
      where: { userId, provider: 'DOJAH' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { metaData: true },
    });
    const reference = (latest?.metaData as { referenceId?: unknown } | null)
      ?.referenceId;
    if (typeof reference !== 'string') return null;
    return { reference, record: await this.dojah.getVerification(reference) };
  }

  /**
   * Judges a fetched record by the webhook's own rules, under the webhook's own locks: the profile row, then the ID's
   * (utils/row-locks.util.ts, steps 2 and 7). Writes nothing.
   */
  async judge(
    tx: Prisma.TransactionClient,
    userId: string,
    { reference, record }: HeldRecord,
  ): Promise<HeldJudgement> {
    await lockProfileRow(tx, userId);
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        firstName: true,
        lastName: true,
        otherName: true,
        deletedAt: true,
        profile: {
          select: {
            identityVerified: true,
            isUnderReview: true,
            kycLevel: true,
            fiatCurrencyConfigId: true,
          },
        },
      },
    });
    const profile = user?.profile;
    if (!profile || user.deletedAt !== null || !isHeld(profile)) {
      return { kind: 'not-held' };
    }
    const assessed = assessVerification(
      record,
      user,
      {
        selfieMatch: getSelfieMatchThreshold(),
        liveness: getLivenessThreshold(),
      },
      reference,
    );
    if (assessed.outcome === 'failed' || assessed.outcome === 'in_progress') {
      return { kind: 'not-finished', outcome: assessed.outcome };
    }
    const reasons = assessed.outcome === 'review' ? [...assessed.reasons] : [];
    const identity = identityOfRecord(record);
    if (
      identity &&
      (await this.vault.lockAndFindOtherHolder(
        tx,
        userId,
        identity.type,
        identity.number,
      ))
    ) {
      reasons.push('identity_in_use');
    }
    return {
      kind: 'held',
      reasons,
      unapprovable: unapprovableReasons(reasons),
      identity,
      attempt: this.dojah.attemptDigest(record),
      profile,
    };
  }

  /**
   * D-040: the name on the ID of a check that is held, as a fetched record has it, for a person to compare. Null when none is
   * held. Under the profile lock, so it is still held when the transaction that asks commits. Writes and logs nothing.
   */
  async nameOnId(
    tx: Prisma.TransactionClient,
    userId: string,
    { reference, record }: HeldRecord,
  ): Promise<{ readonly name: VerifiedName | null } | null> {
    await lockProfileRow(tx, userId);
    const profile = await tx.userProfile.findFirst({
      where: { userId, user: { deletedAt: null } },
      select: { identityVerified: true, isUnderReview: true },
    });
    return profile && isHeld(profile)
      ? { name: nameOfRecord(record, reference) }
      : null;
  }

  /** Records the approval exactly as the webhook records one. In the transaction that judged it, which holds the locks. */
  async approve(
    tx: Prisma.TransactionClient,
    userId: string,
    { reference, record }: HeldRecord,
    judged: Extract<HeldJudgement, { kind: 'held' }>,
  ): Promise<void> {
    if (judged.unapprovable.length > 0 || !judged.identity) {
      throw new Error('a verification nobody may approve reached approve()');
    }
    await this.dojah.recordAssessment(tx, {
      userId,
      profile: judged.profile,
      record,
      reference,
      assessment: {
        outcome: 'approved',
        status: 'completed',
        identity: judged.identity,
      },
      overridden: judged.reasons,
      now: new Date(),
    });
  }

  /** Refuses a held verification; false when none is held. The customer may try again. Asks Dojah nothing. */
  async refuse(tx: Prisma.TransactionClient, userId: string): Promise<boolean> {
    await lockProfileRow(tx, userId);
    const profile = await tx.userProfile.findUnique({
      where: { userId },
      select: { identityVerified: true, isUnderReview: true, kycLevel: true },
    });
    if (!profile || !isHeld(profile)) return false;
    const latest = await tx.kycHistory.findFirst({
      where: { userId, provider: 'DOJAH' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { metaData: true },
    });
    const attempt = (latest?.metaData as { attempt?: unknown } | null)?.attempt;
    await this.dojah.recordStaffRefusal(tx, {
      userId,
      kycLevel: profile.kycLevel,
      attempt: typeof attempt === 'string' ? attempt : null,
      now: new Date(),
    });
    return true;
  }
}
