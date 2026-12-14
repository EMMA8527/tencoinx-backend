import { Injectable } from '@nestjs/common';
import { Otp, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  hashSecret,
  verifySecret,
  verifySecretOrDecoy,
} from '../../utils/crypto.util';
import {
  generateOtpCode,
  isValidOtpCodeFormat,
  normalizeOtpCodeInput,
} from '../../utils/otp.util';

export const OTP_PURPOSE = {
  PASSWORD_RESET: 'PASSWORD_RESET',
  PIN_RESET: 'PIN_RESET',
  SIGN_IN: 'SIGN_IN',
  PHONE_VERIFICATION: 'PHONE_VERIFICATION',
} as const;

const OTP_TTL_MINUTES = Number(process.env.OTP_TTL_MINUTES) || 10;

/**
 * Checks allowed against one code. Each check is claimed on the row before the code is compared, so parallel guesses
 * cannot exceed it: after 5 misses the code is dead and a new one must be requested. A 6-digit code then falls to a given
 * code with probability 5 in 1,000,000, however many addresses the guesses come from.
 */
export const OTP_MAX_ATTEMPTS = 5;

@Injectable()
export class OtpService {
  constructor(private readonly prisma: PrismaService) {}

  async issuePasswordResetCode(userId: string, email: string): Promise<string> {
    return this.issueCode({
      userId,
      email,
      purpose: OTP_PURPOSE.PASSWORD_RESET,
    });
  }

  /** `userId` null: there is no such account. Null after the same hashing as a wrong code (B258). */
  async verifyPasswordResetCode(
    userId: string | null,
    code: string,
  ): Promise<Otp | null> {
    if (userId === null) {
      await verifySecretOrDecoy(normalizeOtpCodeInput(code), null);
      return null;
    }
    return this.verifyCode(userId, code, OTP_PURPOSE.PASSWORD_RESET);
  }

  /**
   * Spends a checked code (B63). Sets `verifiedAt` only while the code is still unused and unexpired, in one conditional
   * update, so of any number of requests that checked the same code in parallel exactly one gets true. Pass the
   * transaction client to tie the claim to the change it authorizes: if that change rolls back, the code is unspent.
   */
  async consume(
    otpId: string,
    db: Pick<Prisma.TransactionClient, 'otp'> = this.prisma,
  ): Promise<boolean> {
    const now = new Date();
    const { count } = await db.otp.updateMany({
      where: { id: otpId, verifiedAt: null, expiresAt: { gt: now } },
      data: { verifiedAt: now },
    });
    return count === 1;
  }

  async issuePinResetCode(userId: string, email: string): Promise<string> {
    return this.issueCode({
      userId,
      email,
      purpose: OTP_PURPOSE.PIN_RESET,
    });
  }

  async verifyPinResetCode(userId: string, code: string): Promise<Otp | null> {
    return this.verifyCode(userId, code, OTP_PURPOSE.PIN_RESET);
  }

  async issueSignInCode(userId: string, email: string): Promise<string> {
    return this.issueCode({
      userId,
      email,
      purpose: OTP_PURPOSE.SIGN_IN,
    });
  }

  async verifySignInCode(userId: string, code: string): Promise<Otp | null> {
    return this.verifyCode(userId, code, OTP_PURPOSE.SIGN_IN);
  }

  async issuePhoneVerificationCode(
    userId: string,
    phone: string,
  ): Promise<string> {
    return this.issueCode({
      userId,
      phone,
      purpose: OTP_PURPOSE.PHONE_VERIFICATION,
    });
  }

  async verifyPhoneVerificationCode(
    userId: string,
    code: string,
  ): Promise<Otp | null> {
    return this.verifyCode(userId, code, OTP_PURPOSE.PHONE_VERIFICATION);
  }

  async clearUnverifiedPhoneVerificationCodes(userId: string): Promise<void> {
    await this.prisma.otp.deleteMany({
      where: {
        userId,
        purpose: OTP_PURPOSE.PHONE_VERIFICATION,
        verifiedAt: null,
      },
    });
  }

  async clearUnverifiedSignInCodes(userId: string): Promise<void> {
    await this.prisma.otp.deleteMany({
      where: {
        userId,
        purpose: OTP_PURPOSE.SIGN_IN,
        verifiedAt: null,
      },
    });
  }

  private async issueCode(input: {
    userId: string;
    email?: string;
    phone?: string;
    purpose: (typeof OTP_PURPOSE)[keyof typeof OTP_PURPOSE];
  }): Promise<string> {
    const { userId, email, phone, purpose } = input;
    const code = generateOtpCode(6);
    const codeHash = await hashSecret(code);
    const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

    await this.prisma.otp.deleteMany({
      where: {
        userId,
        purpose,
        verifiedAt: null,
      },
    });

    await this.prisma.otp.create({
      data: {
        userId,
        email: email ?? null,
        phone: phone ?? null,
        codeHash,
        purpose,
        expiresAt,
        verifiedAt: null,
      },
    });

    return code;
  }

  private async verifyCode(
    userId: string,
    code: string,
    purpose: (typeof OTP_PURPOSE)[keyof typeof OTP_PURPOSE],
  ): Promise<Otp | null> {
    const normalizedCode = normalizeOtpCodeInput(code);
    if (!isValidOtpCodeFormat(normalizedCode)) {
      return null;
    }

    const otps = await this.prisma.otp.findMany({
      where: {
        userId,
        purpose,
        verifiedAt: null,
        expiresAt: { gt: new Date() },
        attempts: { lt: OTP_MAX_ATTEMPTS },
      },
      orderBy: { expiresAt: 'desc' },
    });

    let compared = false;
    for (const otp of otps) {
      if (!(await this.claimAttempt(otp.id))) continue;
      compared = true;
      if (await verifySecret(normalizedCode, otp.codeHash)) {
        return otp;
      }
    }
    // B258: "no code was sent" must not answer faster than "wrong code".
    if (!compared) await verifySecretOrDecoy(normalizedCode, null);

    return null;
  }

  /** Counts one check against the code, atomically; false when the code has no checks left (or was used meanwhile). */
  private async claimAttempt(otpId: string): Promise<boolean> {
    const { count } = await this.prisma.otp.updateMany({
      where: {
        id: otpId,
        verifiedAt: null,
        attempts: { lt: OTP_MAX_ATTEMPTS },
      },
      data: { attempts: { increment: 1 } },
    });
    return count === 1;
  }
}
