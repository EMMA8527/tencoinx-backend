import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { AccountStatus, SessionStatus } from '@prisma/client';
import { API_MESSAGES } from '../../common/constants/api-messages';
import { UserEntity } from './entity/user.entity';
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
  DeleteAccountDto,
} from './dto/user.dto';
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
}
