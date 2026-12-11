import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { AccountStatus, SessionStatus } from '@prisma/client';
import { API_MESSAGES } from '../../common/constants/api-messages';
import { UserAuthEntity, UserEntity } from './entity/user.entity';
import { PrismaService } from '../../prisma/prisma.service';
import {
  hashSecret,
  createPasswordHash,
  verifySecret,
} from '../../utils/crypto.util';
import { clientContextFromRequest } from '../../utils/request-context.util';
import {
  ChangePasswordDto,
  ChangePinDto,
  ChangeUsernameDto,
  DeleteAccountDto,
  UpdateFullNameDto,
} from './dto/user.dto';
import { signupNameFromFullName } from '../../utils/user-name.util';
import { readStoredVerifiedName } from '../../utils/name-match.util';
import { VERIFIED_IDENTITY_SELECT } from '../../utils/verified-name.util';
import { uniqueViolationFields } from '../../utils/prisma-error.util';
import { logUserActivity, USER_ACTIVITY } from '../../utils/user-activity.util';
import { ResetPinDto } from '../authentication/dto/auth.dto';
import { Logger } from '@nestjs/common';
import { OtpService } from 'src/services/otp/otp.service';
import { MailService } from 'src/services/mail/mail.service';
import { AuthRequest } from 'src/common/types/guards.types';
import { ApiKeyService } from 'src/services/api-key/api-key.service';
import { ExchangeRateService } from 'src/services/exchange-rate/exchange-rate.service';
import { formatMoney, parseMoney } from 'src/utils/money.util';
import { PayService } from '../pay/pay.service';
import { CryptoService } from '../crypto/crypto.service';
import { applyBuyFeeToRate } from '../crypto/utils/trade-rate.util';
import { PinAttemptService } from '../../common/security/pin-attempts.service';

/** D-019: refusals for a name change once the identity is verified, and while a verification is being decided (409). */
export const NAME_LOCKED_VERIFIED =
  'Your name can no longer be changed because your identity has been verified.';
export const NAME_LOCKED_PENDING =
  'Your name cannot be changed while your identity verification is in progress.';
/** D-019: refusal for a second username change (409). */
export const USERNAME_ALREADY_CHANGED =
  'You have already changed your username once; it cannot be changed again.';

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly otpService: OtpService,
    private readonly mailService: MailService,
    private readonly apiKeyService: ApiKeyService,
    private readonly payService: PayService,
    private readonly cryptoService: CryptoService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly pinAttempts: PinAttemptService,
  ) {}

  async getMe(userId: string): Promise<UserEntity> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        profile: true,
        devices: true,
      },
    });

    if (!user) {
      throw new NotFoundException(API_MESSAGES.UNABLE_TO_SIGN_IN);
    }

    if (user.deletedAt) {
      throw new NotFoundException(API_MESSAGES.ACCOUNT_DELETED);
    }

    const { profile } = user;
    if (!profile) {
      throw new NotFoundException(API_MESSAGES.UNABLE_TO_SIGN_IN);
    }

    const settings = await this.apiKeyService.getPublicSettings();
    return UserEntity.fromMe({ ...user, profile }, settings);
  }

  /** Home overview: fiat wallet, crypto holdings, their combined total and the app-wide USD rate. */
  async getOverview(req: AuthRequest) {
    const fiat = await this.payService.getFiatOverview(req);
    const [crypto, rate] = await Promise.all([
      this.cryptoService.getPortfolio(req.user.id),
      this.exchangeRateService
        .getRate(fiat.currency)
        .catch((error: unknown) => {
          this.logger.warn(
            `Overview served without an exchange rate: ${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        }),
    ]);

    const usdToLocal = rate?.usdToLocal ?? null;
    const fiatBalance = parseMoney(fiat.balance);
    const fiatInUsd = usdToLocal ? fiatBalance / usdToLocal : null;
    const cryptoInUsd = crypto.totalInUsd;
    const toMoney = (value: number | null) =>
      value === null ? null : formatMoney(value);
    const formattedRate = usdToLocal?.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

    return {
      data: {
        // D-013: the Home greeting (full name, then @username), so Home needs no second request.
        user: {
          fullName: req.user.fullName,
          username: req.user.username,
        },
        wallet: {
          label: 'TCX WALLET',
          currency: fiat.currency,
          symbol: fiat.symbol,
          balance: fiat.balance,
          availableBalance: fiat.balance,
          balanceInUsd: toMoney(fiatInUsd),
        },
        crypto: {
          assets: crypto.assets,
          balanceInUsd: toMoney(cryptoInUsd),
          balanceInLocal: toMoney(usdToLocal ? cryptoInUsd * usdToLocal : null),
        },
        total: {
          balanceInUsd: toMoney(
            fiatInUsd === null ? null : fiatInUsd + cryptoInUsd,
          ),
          balanceInLocal: toMoney(
            usdToLocal ? fiatBalance + cryptoInUsd * usdToLocal : null,
          ),
        },
        kyc: fiat.kyc,
        vipTier: fiat.vipTier,
        exchangeRate:
          rate && usdToLocal
            ? {
                usdToLocal,
                buy: applyBuyFeeToRate(
                  rate.buy,
                  req.platformSettings.cryptoBuyFeePercent,
                ),
                // B111 (D-014): no sell fee; Quidax pays the customer's bank directly.
                sell: rate.sell,
                formatted: `1 USDT = ${fiat.symbol}${formattedRate}`,
                usdFormatted: `1 USD = ${fiat.symbol}${formattedRate} ${fiat.currency}`,
                updatedAt: rate.syncedAt,
              }
            : null,
        accountStatus: fiat.accountStatus,
        quickSend: fiat.quickSend,
        actions: ['deposit', 'withdraw', 'send'],
      },
    };
  }

  async logout(req: AuthRequest): Promise<{ message: string }> {
    const context = clientContextFromRequest(req);

    const { user, sessionId } = req;

    await this.prisma.userSession.updateMany({
      where: {
        id: sessionId,
        userId: user.id,
        status: SessionStatus.ACTIVE,
      },
      data: { status: SessionStatus.REVOKED },
    });

    await this.prisma.userAuditLog.create({
      data: {
        userId: user.id,
        sessionId: sessionId,
        action: 'USER_SIGNOUT',
        description: 'Signed out',
        ipAddress: context.ipAddress,
      },
    });

    return { message: API_MESSAGES.SIGNED_OUT };
  }

  async logoutDevice(
    req: AuthRequest,
    deviceId: string,
  ): Promise<{ message: string }> {
    const context = clientContextFromRequest(req);

    const { user, sessionId } = req;
    const userId = user.id;

    const device = await this.prisma.userDevice.findFirst({
      where: {
        deviceId: deviceId.trim(),
        userId,
      },
      select: { id: true },
    });

    if (!device) {
      throw new NotFoundException('Device not found on this account');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.userSession.updateMany({
        where: {
          userId,
          deviceId: device.id,
          status: SessionStatus.ACTIVE,
        },
        data: { status: SessionStatus.REVOKED },
      });

      await tx.userDevice.update({
        where: { id: device.id },
        data: { isCurrent: false },
      });

      await tx.userAuditLog.create({
        data: {
          userId,
          sessionId,
          deviceId: device.id,
          action: 'DEVICE_SIGNOUT',
          description: `Signed out device ${deviceId.trim()}`,
          ipAddress: context.ipAddress,
        },
      });
    });

    return { message: API_MESSAGES.DEVICE_SIGNED_OUT };
  }

  async logoutAllDevices(req: AuthRequest): Promise<{ message: string }> {
    const context = clientContextFromRequest(req);

    const { user, sessionId } = req;
    const userId = user.id;

    await this.prisma.$transaction(async (tx) => {
      await tx.userSession.updateMany({
        where: {
          userId,
          status: SessionStatus.ACTIVE,
        },
        data: { status: SessionStatus.REVOKED },
      });

      await tx.userDevice.updateMany({
        where: { userId },
        data: { isCurrent: false },
      });

      await tx.userAuditLog.create({
        data: {
          userId,
          sessionId,
          action: 'ALL_DEVICES_SIGNOUT',
          description: 'Signed out from all devices',
          ipAddress: context.ipAddress,
        },
      });
    });

    return { message: API_MESSAGES.ALL_DEVICES_SIGNED_OUT };
  }

  async changePassword(
    req: AuthRequest,
    dto: ChangePasswordDto,
  ): Promise<{ message: string }> {
    const { user, sessionId } = req;

    const userId = user.id;

    const context = clientContextFromRequest(req);

    if (!user?.passwordHash) {
      throw new UnauthorizedException(API_MESSAGES.INVALID_CREDENTIALS);
    }

    const currentValid = await verifySecret(
      dto.currentPassword,
      user.passwordHash,
    );
    if (!currentValid) {
      throw new UnauthorizedException(API_MESSAGES.INVALID_CREDENTIALS);
    }

    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException(
        'new password must be different from current password',
      );
    }

    const passwordHash = await createPasswordHash(dto.newPassword);

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id: userId },
        data: { passwordHash },
        select: { passwordHash: true },
      });

      if (
        !updated.passwordHash ||
        !(await verifySecret(dto.newPassword, updated.passwordHash))
      ) {
        throw new BadRequestException(
          'Unable to update password. Please try again.',
        );
      }

      await tx.userSession.updateMany({
        where: {
          userId,
          status: SessionStatus.ACTIVE,
          id: { not: sessionId },
        },
        data: { status: SessionStatus.REVOKED },
      });

      await tx.userAuditLog.create({
        data: {
          userId,
          sessionId,
          action: 'PASSWORD_CHANGED',
          description: 'Password changed',
          ipAddress: context.ipAddress,
        },
      });
    });

    return { message: API_MESSAGES.PASSWORD_CHANGED };
  }

  async changePin(
    req: AuthRequest,
    dto: ChangePinDto,
  ): Promise<{ message: string }> {
    const { user, sessionId } = req;

    const userId = user.id;

    const context = clientContextFromRequest(req);

    if (!user?.pinHash) {
      throw new BadRequestException('No PIN is set for this account.');
    }

    // Signed in: the money-PIN counter, never the PIN sign-in one.
    const currentValid = await this.pinAttempts.verifyForMoney(
      userId,
      dto.currentPin,
      user.pinHash,
    );
    if (!currentValid) {
      throw new UnauthorizedException(API_MESSAGES.INVALID_CREDENTIALS);
    }

    if (dto.currentPin === dto.newPin) {
      throw new BadRequestException(
        'new pin must be different from current pin',
      );
    }

    const pinHash = await hashSecret(dto.newPin);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { pinHash, pinResetAt: now },
      });

      await tx.userAuditLog.create({
        data: {
          userId,
          sessionId,
          action: 'PIN_CHANGED',
          description: 'Transaction PIN changed',
          ipAddress: context.ipAddress,
        },
      });
    });

    return { message: API_MESSAGES.PIN_CHANGED };
  }

  /** The code goes to the signed-in customer's own email, whatever the body names. */
  async forgotPin(req: AuthRequest): Promise<{ message: string }> {
    const { user } = req;
    const context = clientContextFromRequest(req);

    if (
      !user ||
      user.accountStatus !== AccountStatus.ACTIVE ||
      user.deletedAt
    ) {
      return { message: API_MESSAGES.OTP_EMAIL_ACK };
    }

    const code = await this.otpService.issuePinResetCode(user.id, user.email);

    try {
      await this.mailService.sendPinResetCode(
        user.email,
        code,
        [user.firstName, user.otherName, user.lastName]
          .filter(Boolean)
          .join(' '),
      );
    } catch (error) {
      this.logger.error(
        `failed to deliver pin reset code to user ${user.id}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new BadRequestException(API_MESSAGES.DELIVERY_FAILED);
    }

    await this.prisma.userAuditLog.create({
      data: {
        userId: user.id,
        action: 'PIN_RESET_REQUESTED',
        description: 'PIN reset code sent',
        ipAddress: context.ipAddress,
      },
    });

    return { message: API_MESSAGES.OTP_EMAIL_ACK };
  }

  async resetPin(
    req: AuthRequest,
    dto: ResetPinDto,
  ): Promise<{ message: string }> {
    const { user } = req;
    const context = clientContextFromRequest(req);

    if (
      !user ||
      user.accountStatus !== AccountStatus.ACTIVE ||
      user.deletedAt
    ) {
      throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
    }

    const otp = await this.otpService.verifyPinResetCode(user.id, dto.code);
    if (!otp) {
      throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
    }

    const pinHash = await hashSecret(dto.pin);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      // B63: spend the code in the same transaction as the new PIN, so one code resets the PIN once.
      if (!(await this.otpService.consume(otp.id, tx))) {
        throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
      }

      // A new PIN: the PIN sign-in hard lock (B20) is lifted with it.
      await tx.user.update({
        where: { id: user.id },
        data: { pinHash, pinResetAt: now, pinSignInLockedAt: null },
      });

      await tx.userAuditLog.create({
        data: {
          userId: user.id,
          action: 'PIN_RESET_COMPLETED',
          description: 'PIN reset via app code',
          ipAddress: context.ipAddress,
        },
      });
    });

    await this.pinAttempts.clearAllCounters(user.id);

    return { message: API_MESSAGES.PIN_UPDATED };
  }

  async deleteAccount(
    req: AuthRequest,
    dto: DeleteAccountDto,
  ): Promise<{ message: string }> {
    const { user, sessionId } = req;

    const userId = user.id;

    const context = clientContextFromRequest(req);

    if (!user || user.deletedAt) {
      throw new NotFoundException(API_MESSAGES.ACCOUNT_DELETED);
    }

    if (!user.passwordHash) {
      throw new BadRequestException('No password is set for this account.');
    }

    const passwordValid = await verifySecret(
      dto.currentPassword,
      user.passwordHash,
    );
    if (!passwordValid) {
      throw new UnauthorizedException(API_MESSAGES.INVALID_CREDENTIALS);
    }

    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.userSession.updateMany({
        where: {
          userId,
          status: SessionStatus.ACTIVE,
        },
        data: { status: SessionStatus.REVOKED },
      });

      await tx.user.update({
        where: { id: userId },
        data: { deletedAt: now },
      });

      await tx.userAuditLog.create({
        data: {
          userId,
          sessionId,
          action: 'ACCOUNT_DELETED',
          description: 'Account soft-deleted by user',
          ipAddress: context.ipAddress,
        },
      });
    });

    return { message: API_MESSAGES.ACCOUNT_DELETE_SUCCESS };
  }

  /**
   * D-019 (B28.1 C): the customer corrects their full name before their identity is verified. Same rule as sign-up
   * (UpdateFullNameDto); fullName and the legacy first/last parts (first word, the rest) are written together.
   *
   * Allowed only while there is no verified identity (flag or stored name parts) and no verification in progress or under
   * review (409 otherwise). The profile row is locked (FOR UPDATE) for the check and the write, the same row the Dojah
   * webhook locks, so a verification that lands concurrently is either seen here (refused) or sees the new name.
   * Idempotent: the same name again succeeds and records nothing. O(1) queries.
   */
  async updateFullName(
    userId: string,
    dto: UpdateFullNameDto,
  ): Promise<{ message: string; user: UserAuthEntity }> {
    const name = signupNameFromFullName(dto.fullName);
    const user = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ user_id: string }[]>`
        SELECT user_id FROM user_profiles WHERE user_id = ${userId}::uuid FOR UPDATE`;
      const profile =
        locked.length === 0
          ? null
          : await tx.userProfile.findUnique({
              where: { userId },
              select: {
                ...VERIFIED_IDENTITY_SELECT,
                idVerificationIsProcessing: true,
                isUnderReview: true,
              },
            });
      if (!profile) throw new NotFoundException('User profile not found');
      if (
        profile.identityVerified ||
        readStoredVerifiedName(profile).kind !== 'none'
      ) {
        throw new ConflictException(NAME_LOCKED_VERIFIED);
      }
      if (profile.idVerificationIsProcessing || profile.isUnderReview) {
        throw new ConflictException(NAME_LOCKED_PENDING);
      }

      const current = await tx.user.findUniqueOrThrow({
        where: { id: userId },
      });
      if (
        current.fullName === name.fullName &&
        current.firstName === name.firstName &&
        current.lastName === name.lastName
      ) {
        return current;
      }
      const updated = await tx.user.update({
        where: { id: userId },
        data: {
          fullName: name.fullName,
          firstName: name.firstName,
          lastName: name.lastName,
        },
      });
      // No name in the log: the audit row says what happened, not to whom it was changed.
      await logUserActivity(tx, {
        userId,
        action: USER_ACTIVITY.NAME_CHANGED,
        description: 'Full name changed before identity verification',
      });
      return updated;
    });
    return {
      message: 'Your name has been updated',
      user: UserAuthEntity.from(user),
    };
  }

  /**
   * D-019 (B28.1 D): the customer's one username change. The legacy rule plus no reserved word (ChangeUsernameDto).
   * Every account starts with the change unused (username_changed_at null), whether its username was generated or chosen
   * by a legacy app at sign-up. The user row is locked for the check and the write, so two concurrent changes cannot
   * both use it; the unique index decides a race for one username (409 "username already taken", never a 500).
   * Idempotent: asking for the username already held succeeds without using the change. O(1) queries.
   */
  async changeUsername(
    userId: string,
    dto: ChangeUsernameDto,
  ): Promise<{ message: string; user: UserAuthEntity }> {
    try {
      const user = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
        const current = await tx.user.findUniqueOrThrow({
          where: { id: userId },
        });
        if (current.username === dto.username) return current;
        if (current.usernameChangedAt !== null) {
          throw new ConflictException(USERNAME_ALREADY_CHANGED);
        }
        const updated = await tx.user.update({
          where: { id: userId },
          data: { username: dto.username, usernameChangedAt: new Date() },
        });
        await logUserActivity(tx, {
          userId,
          action: USER_ACTIVITY.USERNAME_CHANGED,
          description: 'Username changed (the one allowed change)',
        });
        return updated;
      });
      return {
        message: 'Your username has been updated',
        user: UserAuthEntity.from(user),
      };
    } catch (error) {
      if (uniqueViolationFields(error)?.includes('username')) {
        throw new ConflictException('username already taken');
      }
      throw error;
    }
  }
}
