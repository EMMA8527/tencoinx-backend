import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { API_MESSAGES } from '../../common/constants/api-messages';
import {
  AccountStatus,
  SessionAuthMethod,
  SessionStatus,
  User,
} from '@prisma/client';
import {
  AuthResultEntity,
  UserAuthEntity,
  type AuthResult,
} from '../user/entity/user.entity';
import { PrismaService } from '../../prisma/prisma.service';
import { MailService } from '../../services/mail/mail.service';
import {
  createSessionToken,
  createPasswordHash,
  hashSecret,
  hashSessionToken,
  verifySecret,
  generateUserUid,
} from '../../utils/crypto.util';
import {
  ForgotPasswordDto,
  ForgotPinDto,
  PinSigninDto,
  ResetPasswordDto,
  ResetPinDto,
  SigninDto,
  SignupDto,
  VerifySigninDto,
} from './dto/auth.dto';
import type { ClientContext } from '../../utils/request-context.util';
import { signInSessionExpiry } from '../../utils/session.util';
import { formatUserName } from '../../utils/user-name.util';

import { OtpService } from '../../services/otp/otp.service';
import { PinAttemptService } from '../../common/security/pin-attempts.service';
const MAX_UID_ATTEMPTS = 5;

export type { AuthResult };

@Injectable()
export class AuthenticationService {
  private readonly logger = new Logger(AuthenticationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly otpService: OtpService,
    private readonly mailService: MailService,
    private readonly pinAttempts: PinAttemptService,
  ) {}

  async signup(
    dto: SignupDto,
    context: ClientContext,
  ): Promise<{ message: string; user: UserAuthEntity }> {
    const email = dto.email;
    const username = dto.username;
    const phone = dto?.phone?.replaceAll('+', '');

    const { currencyCode, country, countryCode } =
      await this.resolveCountryCode(dto.country_id);

    const existing = await this.prisma.user.findFirst({
      where: {
        OR: [{ email }, { username }, { phone }],
      },
      select: { email: true, username: true, phone: true },
    });

    if (existing) {
      if (existing.email === email) {
        throw new ConflictException('email already registered');
      }
      if (existing.username === username) {
        throw new ConflictException('username already taken');
      }
      throw new ConflictException('phone number already registered');
    }

    const passwordHash = await hashSecret(dto.password);
    const pinHash = await hashSecret(dto.pin);
    const uid = await this.createUniqueUid();
    const now = new Date();

    const user = await this.prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          uid,
          email,
          phone,
          passwordHash,
          pinHash,
          pinCreatedAt: now,
          firstName: dto.firstName,
          lastName: dto.lastName,
          username,
          lastActiveAt: now,
          profile: {
            create: {
              country,
              countryCode,
              currencyCode,
              defaultCurrency: currencyCode,
              state: '--',
              invitationCode: dto.invitationCode ?? null,
              fiatCurrencyConfigId: dto.country_id,
            },
          },
        },
        include: {
          profile: true,
        },
      });

      await tx.userAuditLog.create({
        data: {
          userId: created.id,
          action: 'USER_SIGNUP',
          description: 'Account created',
          ipAddress: context.ipAddress,
        },
      });

      await tx.userAuditLog.create({
        data: {
          userId: created.id,
          action: 'PIN_CREATED',
          description: 'Transaction PIN created',
          ipAddress: context.ipAddress,
        },
      });

      return created;
    });

    return {
      message: API_MESSAGES.SIGNUP_SUCCESS,
      user: UserAuthEntity.from(user),
    };
  }

  async signin(
    dto: SigninDto,
    context: ClientContext,
  ): Promise<{ message: string; userId: string }> {
    const user = await this.validateSigninCredentials(dto.email, dto.password);

    const code = await this.otpService.issueSignInCode(user.id, user.email);

    try {
      await this.mailService.sendSignInCode(
        user.email,
        code,
        formatUserName(user),
      );
    } catch (error) {
      this.logger.error(
        `failed to deliver sign-in code to user ${user.id}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new BadRequestException(API_MESSAGES.DELIVERY_FAILED);
    }

    await this.prisma.userAuditLog.create({
      data: {
        userId: user.id,
        action: 'SIGNIN_OTP_SENT',
        description: 'Sign-in verification code sent',
        ipAddress: context.ipAddress,
      },
    });

    return {
      message: API_MESSAGES.SIGNIN_OTP_SENT,
      userId: user.id,
    };
  }

  async verifySignin(
    dto: VerifySigninDto,
    context: ClientContext,
  ): Promise<AuthResult> {
    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
    });

    if (!user) {
      throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
    }

    if (user.deletedAt) {
      throw new UnauthorizedException(API_MESSAGES.ACCOUNT_DELETED);
    }

    if (user.accountStatus !== AccountStatus.ACTIVE) {
      throw new UnauthorizedException(API_MESSAGES.UNABLE_TO_SIGN_IN);
    }

    // if test user skip otp
    if (user.isTestUser) {
      return this.completeSignin(
        user,
        context,
        'USER_SIGNIN',
        SessionAuthMethod.OTP,
      );
    }

    const otp = await this.otpService.verifySignInCode(user.id, dto.code);
    if (!otp) {
      throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
    }

    await this.otpService.markVerified(otp.id);
    // Password + email code is the proof that unlocks PIN sign-in (B20).
    await this.pinAttempts.clearSignInLock(user.id);

    return this.completeSignin(
      user,
      context,
      'USER_SIGNIN',
      SessionAuthMethod.OTP,
    );
  }

  private async validateSigninCredentials(
    email: string,
    password: string,
  ): Promise<User> {
    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user?.passwordHash) {
      throw new UnauthorizedException(API_MESSAGES.INVALID_CREDENTIALS);
    }

    if (user.deletedAt) {
      throw new UnauthorizedException(API_MESSAGES.ACCOUNT_DELETED);
    }

    const passwordValid = await verifySecret(password, user.passwordHash);
    if (!passwordValid) {
      throw new UnauthorizedException(API_MESSAGES.INVALID_CREDENTIALS);
    }

    if (user.accountStatus !== AccountStatus.ACTIVE) {
      throw new UnauthorizedException(API_MESSAGES.UNABLE_TO_SIGN_IN);
    }

    return user;
  }

  async signinWithPin(
    dto: PinSigninDto,
    context: ClientContext,
  ): Promise<AuthResult> {
    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
    });

    if (!user?.pinHash) {
      throw new UnauthorizedException(API_MESSAGES.INVALID_CREDENTIALS);
    }

    if (user.deletedAt) {
      throw new UnauthorizedException(API_MESSAGES.ACCOUNT_DELETED);
    }

    // The PIN sign-in counter and hard lock (B20), separate from the money-PIN check.
    const pinValid = await this.pinAttempts.verifyForSignIn(
      {
        id: user.id,
        pinHash: user.pinHash,
        pinSignInLockedAt: user.pinSignInLockedAt,
      },
      dto.pin,
    );
    if (!pinValid) {
      throw new UnauthorizedException(API_MESSAGES.INVALID_CREDENTIALS);
    }

    return this.completeSignin(
      user,
      context,
      'USER_SIGNIN_PIN',
      SessionAuthMethod.PIN,
    );
  }

  async forgotPassword(
    dto: ForgotPasswordDto,
    context: ClientContext,
  ): Promise<{ message: string }> {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        otherName: true,
        accountStatus: true,
      },
    });

    if (!user || user.accountStatus !== AccountStatus.ACTIVE) {
      return { message: API_MESSAGES.OTP_EMAIL_ACK };
    }

    const code = await this.otpService.issuePasswordResetCode(
      user.id,
      user.email,
    );

    try {
      await this.mailService.sendPasswordResetCode(
        user.email,
        code,
        formatUserName(user),
      );
    } catch (error) {
      this.logger.error(
        `failed to deliver password reset code to user ${user.id}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new BadRequestException(API_MESSAGES.DELIVERY_FAILED);
    }

    await this.prisma.userAuditLog.create({
      data: {
        userId: user.id,
        action: 'PASSWORD_RESET_REQUESTED',
        description: 'Password reset code sent',
        ipAddress: context.ipAddress,
      },
    });

    return { message: API_MESSAGES.OTP_EMAIL_ACK };
  }

  async resetPassword(
    dto: ResetPasswordDto,
    context: ClientContext,
  ): Promise<{ message: string }> {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
      select: {
        id: true,
        accountStatus: true,
      },
    });

    if (!user || user.accountStatus !== AccountStatus.ACTIVE) {
      throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
    }

    const otp = await this.otpService.verifyPasswordResetCode(
      user.id,
      dto.code,
    );
    if (!otp) {
      throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
    }

    const passwordHash = await createPasswordHash(dto.newPassword);

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { passwordHash },
      select: { passwordHash: true },
    });

    if (
      !updated.passwordHash ||
      !(await verifySecret(dto.newPassword, updated.passwordHash))
    ) {
      this.logger.error(`password reset did not persist for user ${user.id}`);
      throw new BadRequestException(
        'Unable to update password. Please try again.',
      );
    }

    await this.prisma.userSession.updateMany({
      where: {
        userId: user.id,
        status: SessionStatus.ACTIVE,
      },
      data: { status: SessionStatus.REVOKED },
    });

    await this.prisma.userAuditLog.create({
      data: {
        userId: user.id,
        action: 'PASSWORD_RESET_COMPLETED',
        description: 'Password reset via app code',
        ipAddress: context.ipAddress,
      },
    });

    await this.otpService.markVerified(otp.id);
    await this.otpService.clearUnverifiedSignInCodes(user.id);

    return { message: API_MESSAGES.PASSWORD_UPDATED };
  }

  private async completeSignin(
    user: User,
    context: ClientContext,
    action: string,
    authMethod: SessionAuthMethod = SessionAuthMethod.OTP,
  ): Promise<AuthResult> {
    if (user.deletedAt) {
      throw new UnauthorizedException(API_MESSAGES.ACCOUNT_DELETED);
    }

    if (user.accountStatus !== AccountStatus.ACTIVE) {
      throw new UnauthorizedException(API_MESSAGES.UNABLE_TO_SIGN_IN);
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastActiveAt: new Date() },
    });

    await this.prisma.userAuditLog.create({
      data: {
        userId: user.id,
        action,
        description: 'Signed in',
        ipAddress: context.ipAddress,
      },
    });

    return this.openSession(user, { ...context, authMethod });
  }

  private async openSession(
    user: User,
    options: ClientContext & {
      authMethod?: SessionAuthMethod;
    } = {},
  ): Promise<AuthResult> {
    const accessToken = createSessionToken();
    const authMethod = options.authMethod;
    const now = new Date();
    const expiresAt = signInSessionExpiry(now);

    const deviceCount = await this.prisma.userDevice.count({
      where: {
        userId: user.id,
      },
    });

    await this.prisma.$transaction(async (tx) => {
      let deviceRecordId: string | undefined;

      if (options.deviceId) {
        // Check if this is the first device for the user. If so, 12 hours withdrawal restrictions will be lifted for this device. Otherwise
        const isFirstDevice = deviceCount == 0;

        if (!isFirstDevice) {
          await tx.userDevice.updateMany({
            where: {
              userId: user.id,
            },
            data: { isCurrent: false },
          });
        }

        const device = await tx.userDevice.upsert({
          where: {
            userId_deviceId: { userId: user.id, deviceId: options.deviceId },
          },
          create: {
            deviceId: options.deviceId,
            deviceName: options.deviceName,
            platform: options.platform!,
            userId: user.id,
            lastSeenAt: now,
            isCurrent: true,
            isFirstDevice,
          },
          update: {
            deviceName: options.deviceName,
            platform: options.platform!,
            lastSeenAt: now,
            isCurrent: true,
          },
        });

        deviceRecordId = device.id;
      }

      await tx.userSession.create({
        data: {
          userId: user.id,
          deviceId: deviceRecordId,
          sessionTokenHash: hashSessionToken(accessToken),
          ipAddress: options.ipAddress,
          userAgent: options.userAgent,
          platform: options.platform!,
          authMethod,
          expiresAt,
          lastActiveAt: now,
        },
      });
    });

    return AuthResultEntity.create(accessToken, expiresAt, user);
  }

  private async createUniqueUid(): Promise<string> {
    for (let attempt = 0; attempt < MAX_UID_ATTEMPTS; attempt++) {
      const uid = generateUserUid();
      const existing = await this.prisma.user.findUnique({
        where: { uid },
        select: { id: true },
      });

      if (!existing) {
        return uid;
      }
    }

    throw new ConflictException('could not allocate user id, try again');
  }

  private async resolveCountryCode(country_id: string) {
    const countryObject = await this.prisma.fiatCurrencyConfig.findUnique({
      where: { id: country_id },
      select: {
        country: true,
        countryCode: true,
        currencyCode: true,
      },
    });

    if (!countryObject) {
      throw new BadRequestException('Invalid country');
    }

    return {
      country: countryObject.country,
      countryCode: countryObject.countryCode,
      currencyCode: countryObject.currencyCode,
    };
  }
}
