import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { KycStatus, NotificationType, Prisma } from '@prisma/client';
import axios, { type AxiosResponse } from 'axios';
import { createHash } from 'node:crypto';
import { isUUID } from 'class-validator';
import { PrismaService } from 'src/prisma/prisma.service';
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
  assessVerification,
  extractVerificationRecord,
  type VerificationAssessment,
} from './dojah-verification';

type WebhookResult = { status: string; message: string };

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
function historyStatusOf(assessment: VerificationAssessment): KycStatus {
  switch (assessment.outcome) {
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
        const locked = await tx.$queryRaw<{ identity_verified: boolean }[]>`
        SELECT identity_verified FROM user_profiles WHERE user_id = ${user.id}::uuid FOR UPDATE`;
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
        const identityTier =
          assessed.outcome === 'approved' && profile.fiatCurrencyConfigId
            ? await tx.kycTierRule.findFirst({
                where: {
                  fiatCurrencyConfigId: profile.fiatCurrencyConfigId,
                  level: 2,
                },
                select: { id: true },
              })
            : null;
        // B86: one ID, one verified account (AML). Checked under the identity's own lock, so two accounts verifying the
        // same ID at once take turns; the partial unique index on verified identities is the backstop.
        const assessment = await this.withIdentityUniqueness(
          tx,
          user.id,
          assessed,
        );

        const historyStatus = historyStatusOf(assessment);
        const latest = await tx.kycHistory.findFirst({
          where: { userId: user.id, provider: 'DOJAH' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { status: true, providerReferenceId: true, metaData: true },
        });
        const latestOutcome = (latest?.metaData as { outcome?: unknown } | null)
          ?.outcome;
        if (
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

        const message = this.customerMessage(assessment, providerMessage);
        await tx.userProfile.update({
          where: { userId: user.id },
          data: this.profileUpdate(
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
            userId: user.id,
            status: historyStatus,
            level: assessment.outcome === 'approved' ? 2 : profile.kycLevel,
            provider: 'DOJAH',
            verificationType:
              assessment.outcome === 'approved'
                ? assessment.identity.type
                : null,
            verificationStatus: recordText(record, 'verification_status'),
            providerReferenceId,
            message,
            // Identifiers and reason codes only: the Dojah record holds ID numbers, photos and addresses.
            metaData: {
              referenceId: userReferenceId,
              outcome: assessment.outcome,
              verificationStatus: assessment.status || null,
              ...(assessment.outcome === 'review'
                ? { reviewReasons: assessment.reasons }
                : {}),
            },
          },
        });

        await this.recordOutcome(tx, user.id, assessment, message, now);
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
      `Processed Dojah verification for user ${user.id}: ${assessment?.outcome ?? 'ignored, already verified'}` +
        (assessment?.outcome === 'review'
          ? ` (${assessment.reasons.join(', ')})`
          : ''),
    );
    return result;
  }

  /**
   * B86: an approval for an ID that another account already verified becomes a review with `identity_in_use`. The other
   * account is never named, logged or hinted at; the customer sees the usual review message.
   *
   * Lock order: the customer's `user_profiles` row (FOR UPDATE, taken by the caller) -> `kyc-identity:<sha256>`.
   * Nothing else takes a `kyc-identity:` lock, and different customers lock different profile rows, so this cannot
   * deadlock. The ID number is compared exactly as it is stored (identity_type lower case, identity_number trimmed).
   * O(1): one indexed lookup.
   *
   * Info finding (B2.2): the lock key is the sha256 of `<type>:<number>`, made here, so the BVN or NIN is never a bound
   * parameter of the lock statement (Postgres statement logs, slow-query logs and pg_stat_activity would show it);
   * Postgres then folds the digest to a lock id (hashtextextended). The lookup below must still bind the number: the
   * column holds it in plain text (B92), and the same transaction writes it. Looking it up by a hash needs a stored keyed
   * hash and an index on it, which is B92's fix, not this one's.
   */
  private async withIdentityUniqueness(
    tx: Prisma.TransactionClient,
    userId: string,
    assessment: VerificationAssessment,
  ): Promise<VerificationAssessment> {
    if (assessment.outcome !== 'approved') return assessment;
    const { type, number } = assessment.identity;
    const key = `kyc-identity:${createHash('sha256').update(`${type}:${number}`).digest('hex')}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    const holder = await tx.userProfile.findFirst({
      where: {
        identityVerified: true,
        identityType: type,
        identityNumber: number,
        userId: { not: userId },
      },
      select: { id: true },
    });
    if (!holder) return assessment;
    return {
      outcome: 'review',
      status: assessment.status,
      reasons: ['identity_in_use'],
    };
  }

  private customerMessage(
    assessment: VerificationAssessment,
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
    assessment: VerificationAssessment,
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
          identityNumber: identity.number,
          // B26.2 (N1): the full record name, middle name(s) included, plus its parts (name-match.util.ts).
          ...verifiedNameColumns(identity.name),
          ...(identity.dob ? { identityVerifiedDob: identity.dob } : {}),
          ...(identity.phone ? { identityVerifiedPhone: identity.phone } : {}),
          ...(identity.type === 'bvn'
            ? {
                bvnNumber: identity.number,
                bvnVerified: true,
                bvnVerifiedAt: now,
              }
            : {}),
          ...(identity.type === 'nin'
            ? {
                ninNumber: identity.number,
                ninVerified: true,
                ninVerifiedAt: now,
              }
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
    assessment: VerificationAssessment,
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
