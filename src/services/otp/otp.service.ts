import { Injectable } from '@nestjs/common';
import { Otp, Prisma } from '@prisma/client';


import { PrismaService } from '../../prisma/prisma.service';
import { hashSecret, verifySecret } from '../../utils/crypto.util';
import { generateOtpCode, isValidOtpCodeFormat, normalizeOtpCodeInput } from '../../utils/otp.util';

export const OTP_PURPOSE = {
  PASSWORD_RESET: 'PASSWORD_RESET',
  PIN_RESET: 'PIN_RESET',
  SIGN_IN: 'SIGN_IN',
  PHONE_VERIFICATION: 'PHONE_VERIFICATION',
} as const;

const OTP_TTL_MINUTES = Number(process.env.OTP_TTL_MINUTES) || 10;

/** MongoDB may omit optional fields; match both null and unset `verifiedAt`. */
function unverifiedOtpFilter(): Prisma.OtpWhereInput {
  return {
    OR: [{ verifiedAt: null }, { verifiedAt: { isSet: false } }],
  };
}

@Injectable()
export class OtpService {
  constructor(private readonly prisma: PrismaService) { }

  async issuePasswordResetCode(
    userId: string,
    email: string,
  ): Promise<string> {
    return this.issueCode({
      userId,
      email,
      purpose: OTP_PURPOSE.PASSWORD_RESET,
    });
  }

  async verifyPasswordResetCode(
    userId: string,
    code: string,
  ): Promise<Otp | null> {
    return this.verifyCode(userId, code, OTP_PURPOSE.PASSWORD_RESET);
  }

  async markVerified(otpId: string): Promise<void> {
    await this.prisma.otp.update({
      where: { id: otpId },
      data: { verifiedAt: new Date() },
    });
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
        ...unverifiedOtpFilter(),
      },
    });
  }

  async clearUnverifiedSignInCodes(userId: string): Promise<void> {
    await this.prisma.otp.deleteMany({
      where: {
        userId,
        purpose: OTP_PURPOSE.SIGN_IN,
        ...unverifiedOtpFilter(),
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
        ...unverifiedOtpFilter(),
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
        ...unverifiedOtpFilter(),
        expiresAt: { gt: new Date() },
      },
      orderBy: { expiresAt: 'desc' },
    });

    for (const otp of otps) {
      const valid = await verifySecret(normalizedCode, otp.codeHash);
      if (valid) {
        return otp;
      }
    }

    return null;
  }
}
