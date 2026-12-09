import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { KycStatus, NotificationType } from '@prisma/client';
import axios, { type AxiosResponse } from 'axios';
import { isUUID } from 'class-validator';
import { PrismaService } from 'src/prisma/prisma.service';
import { ApiKeyService } from '../api-key/api-key.service';
import { cleanJson, redactForLog } from 'src/utils/text.util';
import { logUserActivity, USER_ACTIVITY } from 'src/utils/user-activity.util';
import type { DojahWebhook, DojahWebhookPayload } from './dojah.types';

@Injectable()
export class DojahService {
  private readonly logger = new Logger(DojahService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly apiKeyService: ApiKeyService,
  ) { }

  /**
   * Handle incoming Dojah webhook events for identity / KYC verification.
   */
  async handleWebhook(
    payload: DojahWebhook,
  ): Promise<{ status: string; message: string }> {
    const userReferenceId = payload.referenceId;

    if (!userReferenceId) {
      this.logger.warn('Dojah webhook payload missing user reference');
      return {
        status: 'ignored',
        message: 'No user reference provided in payload',
      };
    }

    const user = await this.findUserByReference(userReferenceId);
    if (!user) {
      this.logger.warn(
        `No user found for Dojah webhook reference: ${redactForLog(userReferenceId)}`,
      );
      return {
        status: 'not_found',
        message: `User not found for reference: ${userReferenceId}`,
      };
    }

    // The body only names the verification; its outcome is always fetched from Dojah.
    const result = await this.getVerification(userReferenceId);

    const verificationStatus = String(result?.verification_status ?? '')
      .trim()
      .toLowerCase();

    // Get Verification status
    const isInProgress = ['pending', 'ongoing'].includes(verificationStatus);
    const isSuccessful =
      result.status === true &&
      !isInProgress &&
      !['failed', 'abandoned'].includes(verificationStatus);
    const isTerminalFailure =
      ['failed', 'abandoned'].includes(verificationStatus) ||
      (result.status === false && !isInProgress);

    // Get user data
    const userData = result.data?.user_data?.data;
    const identityRecord =
      result.data?.id?.data?.id_data ??
      result.data?.government_data?.data ??
      {};
    const firstName =
      userData?.first_name?.trim() ||
      identityRecord.first_name?.trim() ||
      undefined;
    const lastName =
      userData?.last_name?.trim() ||
      identityRecord.last_name?.trim() ||
      undefined;
    const verifiedName = [firstName, lastName].filter(Boolean).join(' ');

    // ID Type
    const identityType = String(
      result.verification_type || result.id_type || '',
    )
      .trim()
      .toLowerCase();
    const identityNumber =
      result.verification_value?.trim() ||
      result.value?.trim() ||
      userData?.id_number?.trim() ||
      identityRecord.document_number?.trim() ||
      undefined;
    const verifiedDob =
      userData?.dob?.trim() ||
      identityRecord.dob?.trim() ||
      identityRecord.date_of_birth?.trim() ||
      undefined;
    const verifiedPhone = userData?.phone_number?.trim() || undefined;
    const message =
      result.message?.trim() ||
      result.data?.user_data?.message?.trim() ||
      result.data?.selfie?.message?.trim() ||
      result.data?.government_data?.message?.trim() ||
      (isSuccessful
        ? 'Identity verification completed successfully'
        : isTerminalFailure
          ? 'Identity verification was not successful'
          : 'Identity verification is still processing');
    const selfieUrl =
      result.selfie_url?.trim() ||
      result.data?.selfie?.data?.selfie_url?.trim() ||
      undefined;
    const verificationUrl =
      result.verification_url?.trim() || payload.verificationUrl || undefined;
    const now = new Date();

    // Dojah retries, and a replay must not add history rows or notify the customer twice.
    if (isSuccessful && user.profile?.identityVerified) {
      return { status: 'success', message: 'Verification already recorded' };
    }

    const identityTier =
      isSuccessful && user.profile?.fiatCurrencyConfigId
        ? await this.prisma.kycTierRule.findFirst({
          where: {
            fiatCurrencyConfigId: user.profile.fiatCurrencyConfigId,
            level: 2,
          },
          select: { id: true },
        })
        : null;

    const verificationData = {
      ...(message ? { idVerificationMsg: message } : {}),
      ...(verificationUrl ? { idVerificationUrl: verificationUrl } : {}),
      ...(isSuccessful
        ? {
          ...(selfieUrl ? { selfieUrl } : {}),
          ...(identityType ? { identityType } : {}),
          ...(identityNumber ? { identityNumber } : {}),
          ...(verifiedName ? { identityVerifiedName: verifiedName } : {}),
          ...(verifiedDob ? { identityVerifiedDob: verifiedDob } : {}),
          ...(verifiedPhone ? { identityVerifiedPhone: verifiedPhone } : {}),
          ...(identityType === 'bvn' && identityNumber
            ? {
              bvnNumber: identityNumber,
              ...(isSuccessful
                ? { bvnVerified: true, bvnVerifiedAt: now }
                : {}),
            }
            : {}),
          ...(identityType === 'nin' && identityNumber
            ? {
              ninNumber: identityNumber,
              ...(isSuccessful
                ? { ninVerified: true, ninVerifiedAt: now }
                : {}),
            }
            : {}),
          kycStatus: KycStatus.VERIFIED,
          kycLevel: 2,
          ...(identityTier ? { kycTierId: identityTier.id } : {}),
          identityVerified: true,
          identityVerifiedAt: now,
          idVerificationIsProcessing: false,
          isUnderReview: false,
          reviewMessage: null,
        }
        : isTerminalFailure
          ? {
            kycStatus: KycStatus.FAILED,
            idVerificationIsProcessing: false,
            reviewMessage: message,
          }
          : {
            kycStatus: KycStatus.PENDING,
            idVerificationIsProcessing: true,
            reviewMessage: message,
          }),
    };

    await this.prisma.$transaction(async (tx) => {

      await tx.userProfile.update({
        where: { userId: user.id },
        data: verificationData
      });

      await tx.kycHistory.create({
        data: {
          userId: user.id,
          status: isSuccessful
            ? KycStatus.VERIFIED
            : isTerminalFailure
              ? KycStatus.FAILED
              : KycStatus.PENDING,
          level: isSuccessful ? 2 : (user.profile?.kycLevel ?? 0),
          provider: 'DOJAH',
          verificationType: identityType || null,
          verificationStatus: result.verification_status?.trim() || null,
          providerReferenceId: result.reference_id?.trim() || null,
          message: message || null,
          // Identifiers only: the full Dojah record holds ID numbers, photos and addresses.
          metaData: {
            referenceId: userReferenceId,
            verificationStatus: result.verification_status?.trim() || null,
            verificationType: identityType || null,
          },
        },
      });

      if (isSuccessful) {
        await tx.user.update({
          where: { id: user.id },
          data: {
            ...(firstName ? { firstName } : {}),
            ...(lastName ? { lastName } : {}),
          },
        });
        await tx.notification.create({
          data: {
            userId: user.id,
            type: NotificationType.SYSTEM,
            title: 'Identity Verification Approved',
            body: 'Your identity has been verified successfully. Level 2 features are now unlocked.',
            metaData: { kycLevel: 2, verifiedAt: now.toISOString() },
          },
        });
        await logUserActivity(tx, {
          userId: user.id,
          action: USER_ACTIVITY.KYC_VERIFIED,
          description: `Identity verified (${identityType || 'identity'})`,
          meta: { kycLevel: 2, identityType },
        });
      } else if (isTerminalFailure) {
        await tx.notification.create({
          data: {
            userId: user.id,
            type: NotificationType.SYSTEM,
            title: 'Identity Verification Failed',
            body: message,
            metaData: { reason: message, failedAt: now.toISOString() },
          },
        });
        await logUserActivity(tx, {
          userId: user.id,
          action: USER_ACTIVITY.KYC_FAILED,
          description: message,
        });
      }
    });

    this.logger.log(
      `Processed Dojah verification for user ${user.id}: ${verificationStatus || 'unknown'}`,
    );
    return {
      status: 'success',
      message: 'Dojah webhook processed successfully',
    };
  }

  async getVerification(referenceId: string): Promise<DojahWebhookPayload> {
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

    let response: AxiosResponse<{ entity?: DojahWebhookPayload }>;
    try {
      response = await axios.get<{ entity?: DojahWebhookPayload }>(
        endpoint.toString(),
        {
          params: { reference_id: referenceId },
          headers: {
            Authorization: config.secretKey,
            AppId: config.appId,
          },
          timeout: 10_000,
          maxRedirects: 0,
        },
      );
    } catch (error) {
      this.logger.error(
        // The axios error carries the secret key in its headers: log its message only.
        `Dojah verification lookup failed for reference ${redactForLog(referenceId)}: ${redactForLog(error)}`,
      );
      throw new ServiceUnavailableException(
        'Unable to confirm verification status with Dojah',
      );
    }

    const entity = response.data?.entity;
    if (!entity || typeof entity !== 'object') {
      throw new ServiceUnavailableException('Dojah returned no verification record');
    }
    return cleanJson(entity);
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
