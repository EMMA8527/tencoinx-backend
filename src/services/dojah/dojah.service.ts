import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { KycStatus, NotificationType, Prisma } from '@prisma/client';
import axios, { type AxiosResponse } from 'axios';
import { isUUID } from 'class-validator';
import { createHash } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { IdentityVault } from '../identity-vault/identity-vault.service';
import { ApiKeyService } from '../api-key/api-key.service';
import { cleanJson, redactForLog } from 'src/utils/text.util';
import { logUserActivity, USER_ACTIVITY } from 'src/utils/user-activity.util';
import { verifiedNameColumns } from 'src/utils/name-match.util';
import {
  getLivenessThreshold,
  getSelfieMatchThreshold,
} from 'src/modules/kyc/constants/kyc.constants';
import type { DojahVerificationRecord, DojahWebhook } from './dojah.types';
import {
  type ApprovedIdentity,
  assessVerification,
  attemptFacts,
  extractVerificationRecord,
  identityOfRecord,
  idTypeOfRecord,
  type VerificationAssessment,
} from './dojah-verification';

type WebhookResult = { status: string; message: string };
/** An approval is by our rules, or by two of our staff. */
type RecordedAssessment =
  | Exclude<VerificationAssessment, { outcome: 'approved' }>
  | ApprovedIdentity;

/** KycHistory.provider of a decision one of our staff made. */
export const STAFF_PROVIDER = 'TENCOINX';

/** What the customer sees while a person reviews their verification. Never says which check failed. */
export const KYC_REVIEW_MESSAGE =
  'We are reviewing your identity verification. We will let you know once it is complete.';

const IN_PROGRESS_MESSAGE = 'Identity verification is still processing';
const APPROVED_MESSAGE = 'Identity verification completed successfully';
const FAILED_MESSAGE = 'Identity verification was not successful';

function recordText(
  record: DojahVerificationRecord,
  key: string,
): string | null {
  const value = record[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function selfieUrlOf(record: DojahVerificationRecord): string | null {
  const nested = (
    record.data as { selfie?: { data?: { selfie_url?: unknown } } } | undefined
  )?.selfie?.data?.selfie_url;
  return (
    recordText(record, 'selfie_url') ??
    (typeof nested === 'string' && nested.trim() ? nested.trim() : null)
  );
}

/** The history status each outcome is recorded under; review is PENDING with `outcome: 'review'` in its metadata. */
function historyStatusOf({ outcome }: RecordedAssessment): KycStatus {
  switch (outcome) {
    case 'approved':
      return KycStatus.VERIFIED;
    case 'failed':
      return KycStatus.FAILED;
    case 'review':
    case 'in_progress':
      return KycStatus.PENDING;
  }
}

@Injectable()
export class DojahService {
  private readonly logger = new Logger(DojahService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly apiKeyService: ApiKeyService,
    private readonly vault: IdentityVault,
  ) {}

  /**
   * Handles a signed Dojah widget webhook. The body only names the verification; its outcome is always fetched back from
   * Dojah and judged by assessVerification (B72). A verified customer is never changed again (B29), and a replay of a
   * result already recorded changes nothing. Webhooks for one customer are serialized on their profile row.
   */
  async handleWebhook(payload: DojahWebhook): Promise<WebhookResult> {
    const userReferenceId = payload.referenceId;

    if (!userReferenceId) {
      this.logger.warn('Dojah webhook payload missing user reference');
      return {
        status: 'ignored',
        message: 'No user reference provided in payload',
      };
    }

    const user = await this.findUserByReference(userReferenceId);
    if (!user?.profile) {
      this.logger.warn(
        `No user profile found for Dojah webhook reference: ${redactForLog(userReferenceId)}`,
      );
      return {
        status: 'not_found',
        message: 'User not found for this reference',
      };
    }

    const profile = user.profile;
    // B29: once verified, a later result (a retry, a second attempt, a failure) never changes the customer.
    if (profile.identityVerified) {
      return { status: 'ignored', message: 'Customer is already verified' };
    }

    const record = await this.getVerification(userReferenceId);

    const providerReferenceId = recordText(record, 'reference_id');
    const verificationUrl =
      recordText(record, 'verification_url') ?? payload.verificationUrl;
    const providerMessage = recordText(record, 'message');
    const now = new Date();

    const { result, assessment } = await this.prisma.$transaction(
      async (tx) => {
        const locked = await tx.$queryRaw<
          { identity_verified: boolean; is_under_review: boolean }[]
        >`
        SELECT identity_verified, is_under_review FROM user_profiles WHERE user_id = ${user.id}::uuid FOR UPDATE`;
        // B29 again, under the lock: a success that landed while we were asking Dojah wins.
        if (locked[0]?.identity_verified !== false) {
          return {
            assessment: null,
            result: {
              status: 'ignored',
              message: 'Customer is already verified',
            },
          };
        }
        // B190: the typed name is judged as it stands under the profile lock, the lock PATCH /user/me/name also takes,
        // so a name edit cannot land between the read and the decision (it either committed first and is judged here,
        // or waits and is then refused as verified or in progress).
        const typed = await tx.user.findUniqueOrThrow({
          where: { id: user.id },
          select: { firstName: true, lastName: true, otherName: true },
        });
        const assessed = assessVerification(
          record,
          typed,
          {
            selfieMatch: getSelfieMatchThreshold(),
            liveness: getLivenessThreshold(),
          },
          userReferenceId,
        );
        // B86: one ID, one verified account (AML). Checked under the identity's own lock, so two accounts verifying the
        // same ID at once take turns; the partial unique index on verified identities is the backstop.
        const assessment = await this.withIdentityUniqueness(
          tx,
          user.id,
          assessed,
        );

        const attempt = this.attemptDigest(record);
        // D-034: a person refused this very attempt. Only a new one is judged again, whatever the rules would say now.
        if (await this.wasRefusedByStaff(tx, user.id, attempt)) {
          return {
            assessment: null,
            result: {
              status: 'ignored',
              message: 'This verification was already decided',
            },
          };
        }

        const historyStatus = historyStatusOf(assessment);
        const latest = await tx.kycHistory.findFirst({
          where: { userId: user.id, provider: 'DOJAH' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { status: true, providerReferenceId: true, metaData: true },
        });
        const latestMeta = latest?.metaData as {
          outcome?: unknown;
          attempt?: unknown;
        } | null;
        const latestOutcome = latestMeta?.outcome;
        // The last result is a review, and the customer is no longer under one: a refusal or a name correction ended it.
        // The app gives Dojah the same reference every time, so only the attempt itself tells a replay of that result
        // from a new attempt that is also held, which must reach the queue.
        const newAttempt =
          assessment.outcome === 'review' &&
          !locked[0].is_under_review &&
          (attempt === null || latestMeta?.attempt !== attempt);
        if (
          !newAttempt &&
          latest &&
          latest.status === historyStatus &&
          latest.providerReferenceId === providerReferenceId &&
          latestOutcome === assessment.outcome
        ) {
          // Dojah retries: a replay of the result already recorded adds no row and no notification.
          return {
            assessment,
            result: {
              status: 'success',
              message: 'Verification already recorded',
            },
          };
        }

        await this.recordAssessment(tx, {
          userId: user.id,
          profile,
          record,
          reference: userReferenceId,
          assessment,
          providerMessage,
          verificationUrl,
          now,
        });
        return {
          assessment,
          result: {
            status: 'success',
            message: 'Dojah webhook processed successfully',
          },
        };
      },
    );

    this.logger.log(
      `Processed Dojah verification for user ${user.id}: ${assessment?.outcome ?? `ignored, ${result.message}`}` +
        (assessment?.outcome === 'review'
          ? ` (${assessment.reasons.join(', ')})`
          : ''),
    );
    return result;
  }

  /**
   * Writes a decided verification: the profile, the history row, and what the customer is told. The one path for Dojah's
   * webhook and for a held verification that two admins approve (HeldVerifications). The caller holds the profile row and,
   * for an approval, has checked that no other account holds the ID (lockAndFindOtherHolder).
   */
  async recordAssessment(
    tx: Prisma.TransactionClient,
    {
      userId,
      profile,
      record,
      reference,
      assessment,
      providerMessage = null,
      verificationUrl = recordText(record, 'verification_url'),
      overridden,
      now,
    }: {
      userId: string;
      profile: { kycLevel: number; fiatCurrencyConfigId: string | null };
      record: DojahVerificationRecord;
      /** What the record was looked up by. */
      reference: string;
      assessment: RecordedAssessment;
      providerMessage?: string | null;
      verificationUrl?: string | null;
      /** The review reasons our staff approved it in spite of. */
      overridden?: readonly string[];
      now: Date;
    },
  ): Promise<void> {
    const identityTier =
      assessment.outcome === 'approved' && profile.fiatCurrencyConfigId
        ? await tx.kycTierRule.findFirst({
            where: {
              fiatCurrencyConfigId: profile.fiatCurrencyConfigId,
              level: 2,
            },
            select: { id: true },
          })
        : null;
    const message = this.customerMessage(assessment, providerMessage);
    await tx.userProfile.update({
      where: { userId },
      data: this.profileUpdate(
        userId,
        assessment,
        message,
        verificationUrl,
        selfieUrlOf(record),
        identityTier?.id ?? null,
        now,
      ),
    });

    await tx.kycHistory.create({
      data: {
        userId,
        status: historyStatusOf(assessment),
        level: assessment.outcome === 'approved' ? 2 : profile.kycLevel,
        provider: 'DOJAH',
        verificationType:
          assessment.outcome === 'approved' ? assessment.identity.type : null,
        verificationStatus: recordText(record, 'verification_status'),
        providerReferenceId: recordText(record, 'reference_id'),
        message,
        // Identifiers and reason codes only: the Dojah record holds ID numbers, photos and addresses.
        metaData: {
          referenceId: reference,
          outcome: assessment.outcome,
          verificationStatus: assessment.status || null,
          idType: idTypeOfRecord(record),
          attempt: this.attemptDigest(record),
          ...(assessment.outcome === 'review'
            ? { reviewReasons: assessment.reasons }
            : {}),
          ...(assessment.outcome === 'failed'
            ? { failureReason: assessment.reason }
            : {}),
          ...(overridden ? { overridden: [...overridden] } : {}),
        },
      },
    });

    await this.recordOutcome(tx, userId, assessment, message, now);
  }

  /**
   * A person refused a verification held for review (D-034): the customer may try again, and reads our own fixed words.
   * `attempt` is the one that was refused (attemptDigest), which no later webhook may judge again. The history row is ours,
   * not Dojah's: the latest DOJAH row stays what Dojah last said. The caller holds the profile row.
   */
  async recordStaffRefusal(
    tx: Prisma.TransactionClient,
    {
      userId,
      kycLevel,
      attempt,
      now,
    }: {
      userId: string;
      kycLevel: number;
      attempt: string | null;
      now: Date;
    },
  ): Promise<void> {
    const assessment = {
      outcome: 'failed',
      status: '',
      reason: 'refused_by_staff',
    } as const;
    await tx.userProfile.update({
      where: { userId },
      data: this.profileUpdate(
        userId,
        assessment,
        FAILED_MESSAGE,
        null,
        null,
        null,
        now,
      ),
    });
    await tx.kycHistory.create({
      data: {
        userId,
        status: KycStatus.FAILED,
        level: kycLevel,
        provider: STAFF_PROVIDER,
        message: FAILED_MESSAGE,
        metaData: {
          outcome: 'failed',
          failureReason: assessment.reason,
          attempt,
        },
      },
    });
    await this.recordOutcome(tx, userId, assessment, FAILED_MESSAGE, now);
  }

  /**
   * Two records with one digest are one attempt (attemptFacts). Safe to store: the ID number is in it as a keyed hash. Null
   * for a record that says nothing yet, which is like every other such record.
   */
  attemptDigest(record: DojahVerificationRecord): string | null {
    const identity = identityOfRecord(record);
    const facts = [
      identity && this.vault.fingerprint(identity.type, identity.number),
      ...attemptFacts(record),
    ];
    if (facts.every((fact) => fact === null)) return null;
    return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
  }

  private async wasRefusedByStaff(
    tx: Prisma.TransactionClient,
    userId: string,
    attempt: string | null,
  ): Promise<boolean> {
    if (attempt === null) return false;
    const refused = await tx.kycHistory.findFirst({
      where: {
        userId,
        provider: STAFF_PROVIDER,
        metaData: { path: ['attempt'], equals: attempt },
      },
      select: { id: true },
    });
    return refused !== null;
  }

  /**
   * B86: an approval for an ID that another account already verified becomes a review with `identity_in_use`. The other
   * account is never named, logged or hinted at; the customer sees the usual review message. The lock, its order and the
   * comparison are the vault's (IdentityVault.lockAndFindOtherHolder): no statement carries the number (B92).
   */
  private async withIdentityUniqueness(
    tx: Prisma.TransactionClient,
    userId: string,
    assessment: VerificationAssessment,
  ): Promise<VerificationAssessment> {
    if (assessment.outcome !== 'approved') return assessment;
    const { type, number } = assessment.identity;
    const heldByAnother = await this.vault.lockAndFindOtherHolder(
      tx,
      userId,
      type,
      number,
    );
    if (!heldByAnother) return assessment;
    return {
      outcome: 'review',
      status: assessment.status,
      reasons: ['identity_in_use'],
    };
  }

  private customerMessage(
    assessment: RecordedAssessment,
    providerMessage: string | null,
  ): string {
    switch (assessment.outcome) {
      case 'approved':
        return APPROVED_MESSAGE;
      case 'review':
        return KYC_REVIEW_MESSAGE;
      case 'failed':
        return providerMessage ?? FAILED_MESSAGE;
      case 'in_progress':
        return IN_PROGRESS_MESSAGE;
    }
  }

  private profileUpdate(
    userId: string,
    assessment: RecordedAssessment,
    message: string,
    verificationUrl: string | null,
    selfieUrl: string | null,
    kycTierId: string | null,
    now: Date,
  ): Prisma.UserProfileUpdateInput {
    const common = {
      idVerificationMsg: message,
      ...(verificationUrl ? { idVerificationUrl: verificationUrl } : {}),
    };
    switch (assessment.outcome) {
      case 'approved': {
        const { identity } = assessment;
        return {
          ...common,
          ...(selfieUrl ? { selfieUrl } : {}),
          identityType: identity.type,
          ...this.vault.seal(userId, identity.type, identity.number),
          identityCountry: identity.country,
          // B26.2 (N1): the full record name, middle name(s) included, plus its parts (name-match.util.ts).
          ...verifiedNameColumns(identity.name),
          ...(identity.dob ? { identityVerifiedDob: identity.dob } : {}),
          ...(identity.phone ? { identityVerifiedPhone: identity.phone } : {}),
          ...(identity.type === 'bvn'
            ? { bvnVerified: true, bvnVerifiedAt: now }
            : {}),
          ...(identity.type === 'nin'
            ? { ninVerified: true, ninVerifiedAt: now }
            : {}),
          kycStatus: KycStatus.VERIFIED,
          kycLevel: 2,
          ...(kycTierId ? { kycTier: { connect: { id: kycTierId } } } : {}),
          identityVerified: true,
          identityVerifiedAt: now,
          idVerificationIsProcessing: false,
          isUnderReview: false,
          reviewMessage: null,
        };
      }
      case 'review':
        // PENDING + processing: the app shows "in progress" until a person approves or rejects it.
        return {
          ...common,
          kycStatus: KycStatus.PENDING,
          idVerificationIsProcessing: true,
          isUnderReview: true,
          reviewMessage: message,
        };
      case 'failed':
        return {
          ...common,
          kycStatus: KycStatus.FAILED,
          idVerificationIsProcessing: false,
          isUnderReview: false,
          reviewMessage: message,
        };
      case 'in_progress':
        return {
          ...common,
          kycStatus: KycStatus.PENDING,
          idVerificationIsProcessing: true,
          reviewMessage: message,
        };
    }
  }

  /** The customer-facing side effects of a newly recorded outcome: name, notification, activity log. */
  private async recordOutcome(
    tx: Prisma.TransactionClient,
    userId: string,
    assessment: RecordedAssessment,
    message: string,
    now: Date,
  ): Promise<void> {
    switch (assessment.outcome) {
      case 'approved':
        // D-013: the customer's own name (users.full_name and its legacy parts) is a display name and stays as they typed
        // it. The government record's name is stored as the verified parts on the profile (verifiedNameColumns, with
        // the outcome), and every identity-bound use reads those (providerPersonName, requireVerifiedName).
        await tx.notification.create({
          data: {
            userId,
            type: NotificationType.SYSTEM,
            title: 'Identity Verification Approved',
            body: 'Your identity has been verified successfully. Level 2 features are now unlocked.',
            metaData: { kycLevel: 2, verifiedAt: now.toISOString() },
          },
        });
        await logUserActivity(tx, {
          userId,
          action: USER_ACTIVITY.KYC_VERIFIED,
          description: `Identity verified (${assessment.identity.type})`,
          meta: { kycLevel: 2, identityType: assessment.identity.type },
        });
        return;
      case 'review':
        await tx.notification.create({
          data: {
            userId,
            type: NotificationType.SYSTEM,
            title: 'Identity Verification Under Review',
            body: message,
            metaData: { underReviewAt: now.toISOString() },
          },
        });
        await logUserActivity(tx, {
          userId,
          action: USER_ACTIVITY.KYC_UNDER_REVIEW,
          description: 'Identity verification held for review',
          meta: { reasons: assessment.reasons },
        });
        return;
      case 'failed':
        await tx.notification.create({
          data: {
            userId,
            type: NotificationType.SYSTEM,
            title: 'Identity Verification Failed',
            body: message,
            metaData: { reason: message, failedAt: now.toISOString() },
          },
        });
        await logUserActivity(tx, {
          userId,
          action: USER_ACTIVITY.KYC_FAILED,
          // B209: `message` can be Dojah's own text, which may quote personal data; the audit row gets ours and a code.
          description: FAILED_MESSAGE,
          meta: { reason: assessment.reason },
        });
        return;
      case 'in_progress':
        return;
    }
  }

  async getVerification(referenceId: string): Promise<DojahVerificationRecord> {
    const config = await this.apiKeyService.getDojahConfig();
    if (!config.appId || !config.secretKey) {
      throw new ServiceUnavailableException(
        'Dojah API credentials are not configured',
      );
    }

    let endpoint: URL;
    try {
      endpoint = new URL(
        '/api/v1/kyc/verification',
        `${config.baseUrl.replace(/\/$/, '')}/`,
      );
    } catch {
      throw new ServiceUnavailableException('Dojah base URL is invalid');
    }
    if (endpoint.protocol !== 'https:') {
      throw new ServiceUnavailableException(
        'Dojah verification endpoint must use HTTPS',
      );
    }

    let response: AxiosResponse<unknown>;
    try {
      response = await axios.get<unknown>(endpoint.toString(), {
        params: { reference_id: referenceId },
        headers: {
          Authorization: config.secretKey,
          AppId: config.appId,
        },
        timeout: 10_000,
        maxRedirects: 0,
      });
    } catch (error) {
      this.logger.error(
        // The axios error carries the secret key in its headers: log its message only.
        `Dojah verification lookup failed for reference ${redactForLog(referenceId)}: ${redactForLog(error)}`,
      );
      throw new ServiceUnavailableException(
        'Unable to confirm verification status with Dojah',
      );
    }

    // EasyOnboard answers the record unwrapped; other Dojah products wrap it in `entity`.
    const record = extractVerificationRecord(response.data);
    if (!record) {
      throw new ServiceUnavailableException(
        'Dojah returned no verification record',
      );
    }
    return cleanJson(record);
  }

  private async findUserByReference(referenceId: string) {
    // 1. Try finding by user id
    if (isUUID(referenceId)) {
      const user = await this.prisma.user.findUnique({
        where: { id: referenceId },
        include: { profile: true },
      });
      if (user) return user;
    }

    // 2. Try finding by user UID (e.g. TCX-XXXX)
    const userByUid = await this.prisma.user.findFirst({
      where: { uid: referenceId },
      include: { profile: true },
    });
    if (userByUid) return userByUid;

    // 3. Try finding by email
    if (referenceId.includes('@')) {
      const userByEmail = await this.prisma.user.findUnique({
        where: { email: referenceId.toLowerCase() },
        include: { profile: true },
      });
      if (userByEmail) return userByEmail;
    }

    return null;
  }
}
