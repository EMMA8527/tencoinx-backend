import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  GenericStatus,
  KycStatus,
  PaymentMethodType,
  Prisma,
  VirtualAccountStatus,
} from '@prisma/client';
import { KYC_ID_TYPES } from '../kyc/constants/kyc.constants';
import {
  asProfileTransactionClient,
  PayoutAccountRecord,
} from 'src/common/types/payout-account-delegate.types';
import { API_MESSAGES } from '../../common/constants/api-messages';
import { PrismaService } from '../../prisma/prisma.service';
import { FlutterWaveService } from '../../services/flutterwave/flutterwave.service';
import { IdentityVault } from '../../services/identity-vault/identity-vault.service';
import { ApnsTokenService } from '../../services/notification/apns-token.service';
import { OtpService } from '../../services/otp/otp.service';
import { TermiiService } from '../../services/termii/termii.service';
import {
  e164Digits,
  normalizePhoneNumber,
  phoneLastFour,
} from '../../utils/phone.util';
import { maskAccountNumber } from '../../utils/money.util';
import {
  BANK_ACCOUNT_NAME_MISMATCH,
  namesMatch,
  type VerifiedName,
} from '../../utils/name-match.util';
import {
  requireVerifiedIdentity,
  type VerifiedIdentityColumns,
  VERIFIED_IDENTITY_SELECT,
  VERIFY_BEFORE,
} from '../../utils/verified-name.util';
import { cleanJson } from '../../utils/text.util';
import {
  isTransientTransactionConflict,
  uniqueViolationFields,
} from '../../utils/prisma-error.util';
import {
  assertAccountNotDeleted,
  lockProfileRow,
  lockPushTokenRows,
  rethrowTransientConflictAs503,
} from '../../utils/row-locks.util';
import {
  DEFAULT_MOBILE_MONEY_PROVIDERS,
  PLATFORM_PAYMENT_METHOD_SLUGS,
  PlatformPaymentMethodSlug,
} from './constants/payment.constants';
import {
  AddPayoutAccountDto,
  AddMobileMoneyDto,
  DeclareAddressDto,
  RequestPhoneNumberOTPDto,
  UpdateNotificationSettingsDto,
  UpdatePushNotificationTokenDto,
  VerifyPhoneNumberOTPDto,
} from './dto/profile.dto';
import { NOTIFICATION_TYPE_LABELS } from '../pay/constants/pay.constants';
import { AuthRequest } from 'src/common/types/guards.types';
import {
  MobileMoneyEntity,
  PayoutAccountEntity,
} from '../pay/entity/payout-account.entity';
import { logUserActivity, USER_ACTIVITY } from 'src/utils/user-activity.util';
import { findProfileFiatConfig } from '../../utils/fiat-config.util';

/**
 * B166, B28.2 N2: the 409 for a number another account has VERIFIED, also when two confirmations race past the
 * pre-check (the partial unique index users_verified_phone_key decides).
 */
export const PHONE_TAKEN =
  'This phone number is already linked to another account';

/** B166, B28.2 N2: a unique violation on users.phone (verified) as PHONE_TAKEN; anything else rethrown unchanged. */
function rethrowPhoneTaken(error: unknown): never {
  if (uniqueViolationFields(error)?.includes('phone')) {
    throw new ConflictException(PHONE_TAKEN);
  }
  throw error;
}

/**
 * B28.2 N2: a transaction-scoped advisory lock on one phone number. The key is the number's sha256 (as the KYC identity
 * lock does, dojah.service.ts), so the number is never a bound parameter Postgres statement logs would show. Lock order:
 * the profile row, then this lock, then user rows (utils/row-locks.util.ts); nothing else takes a `phone:` lock. O(1).
 */
async function lockPhoneNumber(
  tx: Prisma.TransactionClient,
  phone: string,
): Promise<void> {
  const key = `phone:${createHash('sha256').update(phone).digest('hex')}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/**
 * B28.3 R2: lock order step 4 for a phone confirmation: the confirming account's row and the row of every account that
 * typed `phone` without verifying it, in ascending id, in one statement, before anything is written. Two confirmations
 * that would each clear the other's row (each typed the other's number) then wait in the same order instead of
 * deadlocking. FOR NO KEY UPDATE is the lock the UPDATEs that follow take anyway; unlike FOR UPDATE it lets foreign-key
 * inserts (audit rows) for these users proceed. A row that stops matching while this waits (its holder verified another
 * number) is skipped by Postgres's recheck. O(k log k) for k holders (users_phone_idx, then the sort).
 */
async function lockPhoneVerificationRows(
  tx: Prisma.TransactionClient,
  phone: string,
  userId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM users
    WHERE id = ${userId}::uuid OR (phone = ${phone} AND NOT phone_verified)
    ORDER BY id
    FOR NO KEY UPDATE`;
}

/** B28.3 R2: the 503 when Postgres rolled a confirmation back to break a lock conflict; the code is still unspent. */
const PHONE_VERIFY_RETRY =
  'We could not confirm your phone number just now. Please try again.';

const ADDRESS_SAVE_RETRY =
  'We could not save your address just now. Please try again.';

type UserPaymentContext = {
  countryCode: string;
  currencyCode: string;
  phonePrefix: string;
  supportedMethods: PlatformPaymentMethodSlug[];
  hasVirtualAccount: boolean;
  hasMobileMoneyAccount: boolean;
};

@Injectable()
export class ProfileService {
  private readonly logger = new Logger(ProfileService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly flutterWave: FlutterWaveService,
    private readonly termii: TermiiService,
    private readonly otpService: OtpService,
    private readonly identityVault: IdentityVault,
    private readonly apnsTokens: ApnsTokenService,
  ) {}

  async setupPayment(req: AuthRequest) {
    const userId = req.user.id;
    const ctx = await this.getUserPaymentContext(userId);

    if (!this.supportsVirtualAccount(ctx) && !this.supportsMobileMoney(ctx)) {
      throw new BadRequestException(
        'Virtual account and mobile money are not available in your country',
      );
    }

    if (this.supportsVirtualAccount(ctx)) {
      await this.createVirtualAccount(req);
    }
    if (
      this.supportsMobileMoney(ctx) &&
      this.flutterWave.hasMobileMoneyRail(ctx.countryCode)
    ) {
      await this.createMobileMoney(req);
    }

    return {};
  }

  async createVirtualAccount(req: AuthRequest) {
    const user = req.user;
    const userId = user.id;
    const ctx = await this.getUserPaymentContext(userId);

    if (ctx.hasVirtualAccount) {
      this.logger.warn(
        `Virtual account requested for user ${userId}, who already has one; nothing created`,
      );
      return {};
    }

    if (!this.supportsVirtualAccount(ctx)) {
      throw new BadRequestException(
        'Virtual accounts are not supported in your country via FlutterWave',
      );
    }

    const existing = await this.prisma.virtualAccount.findFirst({
      where: {
        userId,
        status: VirtualAccountStatus.ACTIVE,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (existing) {
      return {
        message: 'Virtual account already exists',
        data: this.toVirtualAccountResponse(existing),
      };
    }

    const profile = user.profile;
    const isNigeria = ctx.countryCode === 'NG';
    let bvn: string | undefined;
    let nin: string | undefined;

    const storedNumber =
      isNigeria && profile ? this.identityVault.readNumber(profile) : null;
    if (storedNumber) {
      const identityNumber = storedNumber.trim();
      if (/^\d{11}$/.test(identityNumber)) {
        if (profile?.identityType?.toUpperCase() === KYC_ID_TYPES.BVN) {
          bvn = identityNumber;
        } else {
          nin = identityNumber;
        }
      }
    }

    // B127, D-019: a BVN/NIN-bound account carries the verified name, never the typed one; unverified is refused here,
    // before Flutterwave is called.
    const name = this.verifiedHolderName(
      userId,
      profile,
      VERIFY_BEFORE.virtualAccount,
      'Virtual account',
    );
    const firstName = name.first;
    const lastName = [name.middle, name.last].filter(Boolean).join(' ');
    const phoneNumber = normalizePhoneNumber(user.phone!);

    const flutterWaveAccount = await this.flutterWave.createVirtualAccount({
      email: user.email,
      firstName,
      lastName,
      phoneNumber,
      countryCode: ctx.countryCode,
      currency: ctx.currencyCode,
      txRef: `tcx-va-${userId}-${Date.now()}`,
      narration: 'TenCoinX virtual collection account',
      bvn,
      nin,
    });

    await this.prisma.$transaction(async (tx) => {
      const virtualAccount = await tx.virtualAccount.create({
        data: {
          userId,
          currencyCode: ctx.currencyCode,
          accountNumber: flutterWaveAccount.accountNumber,
          accountName: flutterWaveAccount.accountName,
          bankName: flutterWaveAccount.bankName,
          provider: 'flutterWave',
          status: VirtualAccountStatus.ACTIVE,
          lastActivityAt: new Date(),
          // Provider JSON: NUL and lone surrogates removed, or Postgres refuses the whole write.
          metaData: cleanJson<Prisma.InputJsonValue>(
            flutterWaveAccount.metaData,
          ),
        },
      });

      await tx.userProfile.update({
        where: { userId },
        data: {
          hasVirtualAccount: true,
          virtualAccountId: virtualAccount.id,
        },
      });

      await logUserActivity(tx, {
        userId,
        action: USER_ACTIVITY.VIRTUAL_ACCOUNT_CREATED,
        description: `${virtualAccount.currencyCode} virtual account created (${virtualAccount.bankName ?? 'bank'} ${virtualAccount.accountNumber})`,
      });
    });

    return {
      message: 'Virtual account created successfully',
    };
  }

  /**
   * Sends a code to the number the customer wants to verify. B174 (B28.2): nothing is written to users.phone here; the
   * pending number lives on the OTP row (OtpService.issuePhoneVerificationCode) until the code is confirmed, so asking
   * for a code neither changes the verified number nor reserves anyone's number. B28.2 N2: only a number another account
   * has VERIFIED is refused (409); one that unverified accounts typed is not theirs to hold.
   */
  async requestPhoneNumberOTP(
    userId: string,
    payload: RequestPhoneNumberOTPDto,
  ) {
    // RequestPhoneNumberOTPDto already turned it into E.164 digits (B166, e164Digits), the stored form.
    const phoneNumber = payload.phoneNumber;

    if (await this.verifiedPhoneHolder(this.prisma, phoneNumber, userId)) {
      throw new ConflictException(PHONE_TAKEN);
    }

    const code = await this.otpService.issuePhoneVerificationCode(
      userId,
      phoneNumber,
    );

    await this.termii.sendVerificationCode(phoneNumber, code);

    return {
      message: API_MESSAGES.PHONE_OTP_SENT,
    };
  }

  /**
   * Confirms the SMS code and makes its number the customer's verified phone (B174: the number comes from the OTP row,
   * never from the request). B28.2 N2, in one transaction with the code spent:
   * - a number another account has verified is refused (409 PHONE_TAKEN): the pre-check, and the partial unique index
   *   users_verified_phone_key when two confirmations race (one commits, the other's P2002 is the same 409);
   * - every OTHER account that merely typed the number (unverified) has it cleared (phone = null, an audit row each),
   *   so no reader can ever take a squatter for the owner. Cleared rather than kept: an unverified number proves
   *   nothing, and a stale copy on another account would only confuse support and lookups;
   * - users.phone and users.phone_verified are written with user_profiles.phone_verified, which the guard reads together.
   * B28.3 R2, R3: locks follow the global order (utils/row-locks.util.ts): the profile row, the number's advisory lock,
   * then this account's row and every unverified holder's row in ascending id, in one statement, before any write. Two
   * customers who each typed the other's number at sign-up then take turns instead of deadlocking, and so do a name
   * edit and this for one customer. A deadlock that still happens is a 503 "try again" (everything rolled back, the code
   * included). The level and tier are read under the profile lock: a phone never lowers either (B200).
   * O(k log k) for k unverified holders (index users_phone_idx, then a sort of k + 1 ids).
   */
  async verifyPhoneNumber(userId: string, payload: VerifyPhoneNumberOTPDto) {
    const code = payload.code.trim();
    const otp = await this.otpService.verifyPhoneVerificationCode(userId, code);

    if (!otp?.phone) {
      throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
    }

    // Stored by requestPhoneNumberOTP in the canonical form; parsed again so a row written before B28.2 N1 is read alike.
    const phoneNumber = e164Digits(otp.phone);
    if (phoneNumber === null) {
      this.logger.error(
        `Phone verification for user ${userId}: the pending number is not a valid phone`,
      );
      throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
    }
    const now = new Date();

    try {
      await this.prisma.$transaction(async (tx) => {
        // Lock order step 2: the profile row, which the name edit and the Dojah webhook lock first too.
        if (!(await lockProfileRow(tx, userId))) {
          throw new NotFoundException('User profile not found');
        }
        // B207: a deletion that committed while this waited for the profile row; the number must stay free.
        await assertAccountNotDeleted(tx, userId);
        const profile = await tx.userProfile.findUniqueOrThrow({
          where: { userId },
          select: {
            kycLevel: true,
            kycTierId: true,
            fiatCurrencyConfigId: true,
          },
        });
        const level = Math.max(profile.kycLevel, 1);
        const kycTierId = await this.tierAfterPhone(tx, userId, profile, level);

        // B63: spend the code with the change it authorizes; a parallel request with the same code gets nothing.
        if (!(await this.otpService.consume(otp.id, tx))) {
          throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
        }

        // Step 3: confirmations of one number take turns. The second then sees the first's verified number: 409.
        await lockPhoneNumber(tx, phoneNumber);
        // Step 4: this account and every unverified holder of the number, in id order, before any write.
        await lockPhoneVerificationRows(tx, phoneNumber, userId);
        if (await this.verifiedPhoneHolder(tx, phoneNumber, userId)) {
          throw new ConflictException(PHONE_TAKEN);
        }
        await this.releaseUnverifiedHolders(tx, phoneNumber, userId);

        await tx.user
          .update({
            where: { id: userId },
            data: {
              phone: phoneNumber,
              phoneVerified: true,
              lastActiveAt: now,
            },
          })
          .catch(rethrowPhoneTaken);

        await tx.userProfile.update({
          where: { userId },
          data: {
            phoneVerified: true,
            kycLevel: level,
            identityVerifiedPhone: phoneNumber,
            kycTierId,
            updatedAt: now,
          },
        });

        await tx.kycHistory.create({
          data: {
            userId,
            status: KycStatus.VERIFIED,
            level,
            provider: 'INTERNAL',
            verificationType: 'PHONE',
            verificationStatus: 'COMPLETED',
            message: 'Phone number verified successfully',
          },
        });

        // B197: the last four digits only; the audit text is shown in the admin.
        await logUserActivity(tx, {
          userId,
          action: USER_ACTIVITY.PHONE_VERIFIED,
          description: `Phone number ending ${phoneLastFour(phoneNumber)} verified`,
        });
      });
    } catch (error) {
      if (isTransientTransactionConflict(error)) {
        this.logger.warn(
          `Phone verification for user ${userId} rolled back by a lock conflict; the customer is asked to retry`,
        );
      }
      rethrowTransientConflictAs503(error, PHONE_VERIFY_RETRY);
    }

    await this.otpService.clearUnverifiedPhoneVerificationCodes(userId);

    return {
      message: API_MESSAGES.PHONE_VERIFIED,
    };
  }

  /**
   * The tier to store when a phone is verified at `level` (the customer's level, at least 1). A level 2 customer keeps
   * the tier they have (B200); one who has none gets the tier of their own level, never the level 1 tier, and stays
   * without one (logged) when the country has no such rule (B208: the limits then fall back, kyc-limits.ts resolveTier).
   * At level 1 the rule must exist (404). Tiers belong to the country config the customer signed up with. Call with the
   * profile row locked. O(1), a unique index.
   */
  private async tierAfterPhone(
    tx: Prisma.TransactionClient,
    userId: string,
    profile: {
      kycLevel: number;
      kycTierId: string | null;
      fiatCurrencyConfigId: string | null;
    },
    level: number,
  ): Promise<string | null> {
    if (profile.kycLevel > 1 && profile.kycTierId !== null) {
      return profile.kycTierId;
    }
    const tier = profile.fiatCurrencyConfigId
      ? await tx.kycTierRule.findUnique({
          where: {
            fiatCurrencyConfigId_level: {
              fiatCurrencyConfigId: profile.fiatCurrencyConfigId,
              level,
            },
          },
          select: { id: true },
        })
      : null;
    if (tier) return tier.id;
    if (level === 1) throw new NotFoundException('KYC tier not found');
    this.logger.warn(
      `No KYC tier rule for level ${level} in the country config of user ${userId}; the profile keeps no tier`,
    );
    return null;
  }

  /** Whether another live or deleted account holds `phone` VERIFIED (B28.2 N2). O(1): the partial unique index. */
  private async verifiedPhoneHolder(
    db: Pick<Prisma.TransactionClient, 'user'>,
    phone: string,
    userId: string,
  ): Promise<boolean> {
    const holder = await db.user.findFirst({
      where: { phone, phoneVerified: true, id: { not: userId } },
      select: { id: true },
    });
    return holder !== null;
  }

  /**
   * B28.2 N2: clears `phone` from every other account that typed it without verifying it, inside the confirming
   * transaction; each gets an audit row (no number in it). Returns how many were cleared. O(k), one statement each way.
   */
  private async releaseUnverifiedHolders(
    tx: Prisma.TransactionClient,
    phone: string,
    userId: string,
  ): Promise<number> {
    const released = await tx.$queryRaw<{ id: string }[]>`
      UPDATE users SET phone = NULL
      WHERE phone = ${phone} AND NOT phone_verified AND id <> ${userId}::uuid
      RETURNING id`;
    if (released.length > 0) {
      await tx.userAuditLog.createMany({
        data: released.map(({ id }) => ({
          userId: id,
          action: USER_ACTIVITY.PHONE_RELEASED,
          description:
            'Unverified phone number removed: another account verified it',
        })),
      });
    }
    return released.length;
  }

  async getPayoutAccounts(
    userId: string,
  ): Promise<{ data: PayoutAccountEntity[] }> {
    const payoutAccounts = await this.prisma.payoutAccount.findMany({
      where: {
        userId,
        status: GenericStatus.ACTIVE,
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      include: {
        paymentMethod: true,
      },
    });

    return {
      data: payoutAccounts.map((account) =>
        this.toPayoutAccountEntity(account),
      ),
    };
  }

  async addBackAccount(
    userId: string,
    dto: AddPayoutAccountDto,
  ): Promise<{ data: PayoutAccountEntity }> {
    const ctx = await this.getUserPaymentContext(userId);

    if (!ctx.supportedMethods.includes('bank_transfer')) {
      throw new BadRequestException(
        'Bank transfer is not supported in your country',
      );
    }

    const accountNumber = dto.accountNumber.trim();
    const bankCode = dto.bankCode.trim();
    const bankName = dto.bankName.trim();
    const currency = dto.currency.trim().toUpperCase() || ctx.currencyCode;
    const paymentMethodType = PaymentMethodType.BANK_TRANSFER;

    // B110: a bank payout account must be in the customer's verified (KYC) name, by the one shared rule (namesMatch),
    // which fails closed on an empty, one-word or non-Latin name. The name the customer typed (dto.accountName) is not
    // compared: once the bank's name is checked against the KYC name, what was typed adds nothing.
    const verifiedName = await this.verifiedIdentityName(userId);

    const resolved = await this.flutterWave.resolveAccount(
      accountNumber,
      bankCode,
    );

    const verifiedAccountName = resolved.accountName;

    // The bank's name for the account is not echoed back: it belongs to whoever owns the account, maybe not this caller.
    if (!namesMatch(verifiedName, verifiedAccountName)) {
      throw new BadRequestException(BANK_ACCOUNT_NAME_MISMATCH);
    }

    const existing = await this.prisma.payoutAccount.findFirst({
      where: {
        userId,
        status: GenericStatus.ACTIVE,
        accountNumber,
        bankCode,
      },
      select: { id: true },
    });

    if (existing) {
      throw new BadRequestException(
        'This bank account is already linked to your profile',
      );
    }

    const shouldBeDefault =
      dto.isDefault ??
      (await this.prisma.payoutAccount.count({
        where: { userId, status: GenericStatus.ACTIVE },
      })) === 0;

    const now = new Date();

    const payoutAccount = await this.prisma.$transaction(async (tx) => {
      const profileTx = asProfileTransactionClient(tx);

      if (shouldBeDefault) {
        await profileTx.payoutAccount.updateMany({
          where: { userId, status: GenericStatus.ACTIVE, isDefault: true },
          data: { isDefault: false, updatedAt: now },
        });
      }

      let paymentMethod = await profileTx.paymentMethod.findFirst({
        where: {
          methodType: paymentMethodType,
        },
      });

      if (!paymentMethod) {
        paymentMethod = await profileTx.paymentMethod.create({
          data: {
            methodType: paymentMethodType,
            displayName: 'Bank Account',
          },
        });
      }

      const created = await profileTx.payoutAccount.create({
        data: {
          userId,
          paymentMethodId: paymentMethod.id,
          methodType: paymentMethodType,
          accountName: verifiedAccountName,
          accountNumber: resolved.accountNumber,
          bankName: bankName,
          bankCode,
          currencyCode: currency,
          countryCode: ctx.countryCode,
          isDefault: shouldBeDefault,
          isVerified: true,
          status: GenericStatus.ACTIVE,
          updatedAt: now,
        },
        include: {
          paymentMethod: true,
        },
      });

      await logUserActivity(tx, {
        userId,
        action: USER_ACTIVITY.PAYOUT_ACCOUNT_ADDED,
        description: `Bank account added: ${created.bankName} ${maskAccountNumber(created.accountNumber)}`,
      });

      return created;
    });

    return {
      data: this.toPayoutAccountEntity(payoutAccount),
    };
  }

  async createMobileMoney(
    req: AuthRequest,
  ): Promise<{ message: string; data?: any }> {
    const { user } = req;
    const userId = user.id;
    const ctx = await this.getUserPaymentContext(userId);

    if (ctx.hasMobileMoneyAccount) {
      this.logger.warn(
        `Mobile money account requested for user ${userId}, who already has one; nothing created`,
      );
      return {
        message: 'Mobile money account already exists',
      };
    }

    if (!ctx.supportedMethods.includes('mobile_money')) {
      throw new BadRequestException(
        'Mobile money is not supported in your country',
      );
    }

    if (!this.flutterWave.hasMobileMoneyRail(ctx.countryCode)) {
      throw new BadRequestException(
        'Mobile money is not supported in your country via FlutterWave',
      );
    }

    const existing = await this.findActiveMobileMoneyAccount(userId);
    if (existing) {
      await this.markMobileMoneyProvisioned(userId);
      return {
        message: 'Mobile money account already exists',
        data: this.toMobileMoneyEntity(existing),
      };
    }

    // D-019: the collection account is opened in the verified name; refused before any provider call when unverified.
    const accountName = this.verifiedHolderName(
      userId,
      user.profile,
      VERIFY_BEFORE.mobileMoneyLink,
      'Mobile money',
    ).full;

    const network = DEFAULT_MOBILE_MONEY_PROVIDERS[ctx.countryCode];
    if (!network) {
      throw new BadRequestException(
        'No default mobile money provider is configured for your country',
      );
    }

    // TODO - Call FlutterWave to Create Mobile Money - similar to what you did with virtual accounts
    // This is different from AddMobileMoney
    // Create a new Model(network, phoneNumber, countryCode, ....) to store Mobile Money Account
    // Check how i did virtual account linking to a user profile - function - createVirtualAccount
    // Unlike virtual accounts, FlutterWave has no endpoint that mints a mobile money
    // wallet — the wallet is the subscriber's own MSISDN. Provisioning therefore means
    // confirming the network is live on FlutterWave, then storing the account.
    const providerCode = this.flutterWave.resolveMobileMoneyBankCode(
      ctx.countryCode,
      network,
    );
    await this.assertNetworkLiveOnFlutterWave(ctx.countryCode, network);

    const data = await this.linkMobileMoneyAccount(userId, ctx, {
      phoneNumber: user.phone!,
      network,
      accountName,
      currency: ctx.currencyCode,
      providerCode,
    });

    return {
      message: 'Mobile money account created successfully',
      data,
    };
  }

  /**
   * Best-effort confirmation that the network is enabled on the FlutterWave account.
   * The static rail table stays authoritative — a provider outage or missing API
   * credentials must not block provisioning.
   */
  private async assertNetworkLiveOnFlutterWave(
    countryCode: string,
    network: string,
  ): Promise<void> {
    let networks: { network?: string; name?: string }[];
    try {
      networks = await this.flutterWave.listMobileMoneyNetworks(countryCode);
    } catch {
      return;
    }

    if (!Array.isArray(networks) || networks.length === 0) {
      return;
    }

    const wanted = network.replace(/[\s-]+/g, '').toUpperCase();
    const known = networks.some((entry) =>
      [entry?.network, entry?.name]
        .filter((value): value is string => typeof value === 'string')
        .some((value) => {
          const candidate = value.replace(/[\s-]+/g, '').toUpperCase();
          return candidate.includes(wanted) || wanted.includes(candidate);
        }),
    );

    if (!known) {
      throw new BadRequestException(
        `${network} is not enabled for mobile money in your country`,
      );
    }
  }

  async addMobileMoney(
    userId: string,
    dto: AddMobileMoneyDto,
  ): Promise<{ data: MobileMoneyEntity }> {
    const ctx = await this.getUserPaymentContext(userId);

    if (!ctx.supportedMethods.includes('mobile_money')) {
      throw new BadRequestException(
        'Mobile money is not supported in your country',
      );
    }

    if (!this.flutterWave.hasMobileMoneyRail(ctx.countryCode)) {
      throw new BadRequestException(
        'Mobile money is not supported in your country via FlutterWave',
      );
    }

    const network = dto.network.trim();
    const providerCode = this.flutterWave.resolveMobileMoneyBankCode(
      ctx.countryCode,
      network,
    );

    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: VERIFIED_IDENTITY_SELECT,
    });
    // D-019: linked in the verified name only; unverified is refused before anything is stored.
    const accountName = this.verifiedHolderName(
      userId,
      profile,
      VERIFY_BEFORE.mobileMoneyLink,
      'Mobile money',
    ).full;

    const data = await this.linkMobileMoneyAccount(userId, ctx, {
      phoneNumber: dto.phoneNumber.trim(),
      network,
      accountName,
      currency: ctx.currencyCode,
      isDefault: dto.isDefault,
      providerCode,
    });

    return { data };
  }

  private async linkMobileMoneyAccount(
    userId: string,
    ctx: UserPaymentContext,
    input: {
      phoneNumber: string;
      network: string;
      currency?: string;
      accountName: string;
      isDefault?: boolean;
      /** FlutterWave `account_bank` code for the network, resolved by the caller. */
      providerCode?: string;
    },
  ): Promise<MobileMoneyEntity> {
    const network = input.network.trim();
    const currency = input.currency?.trim().toUpperCase() || ctx.currencyCode;
    const paymentMethodType = PaymentMethodType.MOBILE_MONEY;
    const normalizedPhone = this.normalizeMobileMoneyPhone(
      input.phoneNumber,
      ctx.phonePrefix,
    );

    const existing = await this.prisma.payoutAccount.findFirst({
      where: {
        userId,
        status: GenericStatus.ACTIVE,
        methodType: PaymentMethodType.MOBILE_MONEY,
        accountNumber: normalizedPhone,
        bankName: network,
        phonePrefix: ctx.phonePrefix,
      },
      select: { id: true },
    });

    if (existing) {
      throw new BadRequestException(
        'This mobile money account is already linked to your profile',
      );
    }

    const shouldBeDefault =
      input.isDefault ??
      (await this.prisma.payoutAccount.count({
        where: { userId, status: GenericStatus.ACTIVE },
      })) === 0;

    const now = new Date();

    const mobileMoney = await this.prisma.$transaction(async (tx) => {
      const profileTx = asProfileTransactionClient(tx);

      if (shouldBeDefault) {
        await profileTx.payoutAccount.updateMany({
          where: { userId, status: GenericStatus.ACTIVE, isDefault: true },
          data: { isDefault: false, updatedAt: now },
        });
      }

      let paymentMethod = await profileTx.paymentMethod.findFirst({
        where: {
          methodType: paymentMethodType,
        },
      });

      if (!paymentMethod) {
        paymentMethod = await profileTx.paymentMethod.create({
          data: {
            methodType: paymentMethodType,
            displayName: 'Mobile Money',
          },
        });
      }

      const created = await profileTx.payoutAccount.create({
        data: {
          userId,
          paymentMethodId: paymentMethod.id,
          methodType: paymentMethodType,
          accountName: input.accountName.trim() || network,
          accountNumber: normalizedPhone,
          bankName: network,
          bankCode: input.providerCode ?? null,
          phonePrefix: ctx.phonePrefix,
          currencyCode: currency,
          countryCode: ctx.countryCode,
          isDefault: shouldBeDefault,
          isVerified: true,
          status: GenericStatus.ACTIVE,
          updatedAt: now,
        },
        include: {
          paymentMethod: true,
        },
      });

      await profileTx.userProfile.update({
        where: { userId },
        data: { hasMobileMoneyAccount: true, updatedAt: now },
      });

      await logUserActivity(tx, {
        userId,
        action: USER_ACTIVITY.PAYOUT_ACCOUNT_ADDED,
        // B197 (B28.3): a mobile money account number is a phone number: the last four digits only.
        description: `Mobile money added: ${created.bankName} number ending ${phoneLastFour(created.accountNumber)}`,
      });

      return created;
    });

    return this.toMobileMoneyEntity(mobileMoney);
  }

  /** Backfills the profile flag when a mobile money account exists but the flag was never set. */
  private async markMobileMoneyProvisioned(userId: string): Promise<void> {
    await this.prisma.userProfile.update({
      where: { userId },
      data: { hasMobileMoneyAccount: true, updatedAt: new Date() },
    });
  }

  private async findActiveMobileMoneyAccount(userId: string) {
    return this.prisma.payoutAccount.findFirst({
      where: {
        userId,
        status: GenericStatus.ACTIVE,
        methodType: PaymentMethodType.MOBILE_MONEY,
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      include: {
        paymentMethod: true,
      },
    });
  }

  async deletePayoutAccount(
    userId: string,
    payoutAccountId: string,
  ): Promise<Record<string, never>> {
    const payoutAccount = await this.prisma.payoutAccount.findFirst({
      where: {
        id: payoutAccountId,
        userId,
        status: GenericStatus.ACTIVE,
      },
      select: {
        id: true,
        paymentMethodId: true,
      },
    });

    if (!payoutAccount) {
      throw new NotFoundException('Payout account not found');
    }

    const activePayoutMethods = await this.prisma.payoutAccount.count({
      where: {
        userId,
        status: GenericStatus.ACTIVE,
      },
    });

    if (activePayoutMethods <= 1) {
      throw new BadRequestException(
        'Cannot delete your only active payout method',
      );
    }

    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const profileTx = asProfileTransactionClient(tx);

      await profileTx.payoutAccount.update({
        where: { id: payoutAccount.id },
        data: {
          status: GenericStatus.REMOVED,
          isDefault: false,
          updatedAt: now,
        },
      });

      const nextDefault = await profileTx.payoutAccount.findFirst({
        where: {
          userId,
          status: GenericStatus.ACTIVE,
          id: { not: payoutAccount.id },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });

      if (nextDefault) {
        await profileTx.payoutAccount.update({
          where: { id: nextDefault.id },
          data: { isDefault: true, updatedAt: now },
        });
      }
    });

    return {};
  }

  /**
   * Stores the FCM token on the device of the caller's session (D-005), where push looks for it. A token belongs to one
   * app install, so it is taken off any other device row first (a phone handed to another account, a reinstall): nobody
   * gets pushes meant for the account now signed in on it.
   *
   * The token then means "send here" until the customer ends it (PushService.sendToUser), so it is saved only while the
   * session that registers it is still active (lockPushTokenRows): the exchange below leaves time for a sign-out.
   *
   * D-030: an iPhone sends Apple's token (tokenType APNS); only the FCM token Google exchanges it for is stored. That call
   * comes before the transaction, and when it fails (503) nothing is saved.
   *
   * Also written to UserProfile.pushNotificationToken (expand step, AGENTS.md section 8): nothing in this repo reads it any
   * more, but the admin's copy of the schema does, and dropping it is a contract step for the CTO. The other profile's
   * copy is cleared for the same reason as the device's.
   */
  async upsertPushNotificationToken(
    userId: string,
    { id: sessionId, deviceId }: { id: string; deviceId: string | null },
    dto: UpdatePushNotificationTokenDto,
  ): Promise<Record<string, never>> {
    const sent = dto.token.trim();
    if (!sent) {
      throw new BadRequestException('Push notification token is required');
    }

    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!profile) {
      throw new NotFoundException('User profile not found');
    }

    const token =
      dto.tokenType === 'APNS'
        ? await this.apnsTokens.toFcmToken(sent, dto.apnsSandbox === true)
        : sent;

    const save = () =>
      this.prisma.$transaction(async (tx) => {
        const now = new Date();
        // B202: every row this writes, profiles then devices, each in id order, before the first write. A row that
        // gains the token after this is another save's device, so the unique index below sends us round again.
        const { profileIds, deviceIds } = await lockPushTokenRows(tx, [token], {
          userId,
          sessionId,
          deviceId,
        });
        await tx.userProfile.updateMany({
          where: {
            id: { in: profileIds },
            pushNotificationToken: token,
            userId: { not: userId },
          },
          data: { pushNotificationToken: null },
        });
        await tx.userProfile.update({
          where: { userId },
          data: { pushNotificationToken: token, updatedAt: now },
        });
        // Registering a token is the app asking for push, so push is turned on: but only while the customer has never
        // chosen for themselves. Once they switch it off (or on) in settings, a later registration leaves it alone.
        await tx.userProfile.updateMany({
          where: { userId, pushPreferenceSetAt: null },
          data: { pushNotificationEnable: true },
        });
        if (deviceId) {
          await tx.userDevice.updateMany({
            where: { id: { in: deviceIds, not: deviceId }, pushToken: token },
            data: { pushToken: null, pushTokenUpdatedAt: now },
          });
          // Last: waiting on the unique index for another save of this token then never holds up a lock that save needs.
          // The device is the session's own, and its owner is the caller: the where clause says both.
          const { count } = await tx.userDevice.updateMany({
            where: { id: deviceId, userId },
            data: { pushToken: token, pushTokenUpdatedAt: now },
          });
          if (count !== 1) {
            throw new NotFoundException('Device not found');
          }
        }
      });

    try {
      await save();
    } catch (error) {
      // Two sessions registering the same token at once: one loses on the unique index. Once more settles it.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        await save();
      } else {
        throw error;
      }
    }

    if (!deviceId) {
      // Sessions always carry a device today; one without cannot receive push, only the profile copy is kept.
      this.logger.warn(
        `Push token for user ${userId} stored on the profile only: the session has no device`,
      );
    }
    return {};
  }

  /**
   * YC4: the address the customer says they live at. Declared, never verified, and no feature waits for it. Saving the
   * same one again writes nothing. The audit row says that it changed, not what it is.
   */
  async declareAddress(userId: string, dto: DeclareAddressDto) {
    const { address, city, state } = dto;
    const addressDeclaredAt = await this.prisma
      .$transaction(async (tx) => {
        if (!(await lockProfileRow(tx, userId))) {
          throw new NotFoundException('User profile not found');
        }
        await assertAccountNotDeleted(tx, userId);
        const saved = await tx.userProfile.findUniqueOrThrow({
          where: { userId },
          select: {
            address: true,
            city: true,
            state: true,
            addressDeclaredAt: true,
          },
        });
        if (
          saved.addressDeclaredAt &&
          saved.address === address &&
          saved.city === city &&
          saved.state === state
        ) {
          return saved.addressDeclaredAt;
        }
        const now = new Date();
        await tx.userProfile.update({
          where: { userId },
          data: { address, city, state, addressDeclaredAt: now },
        });
        await logUserActivity(tx, {
          userId,
          action: USER_ACTIVITY.ADDRESS_DECLARED,
          description: 'Address saved by the customer',
        });
        return now;
      })
      .catch((error: unknown) =>
        rethrowTransientConflictAs503(error, ADDRESS_SAVE_RETRY),
      );
    return {
      message: 'Address saved',
      data: { address, city, state, addressDeclaredAt },
    };
  }

  async updateNotificationSettings(
    userId: string,
    dto: UpdateNotificationSettingsDto,
  ): Promise<Record<string, never>> {
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { id: true },
    });

    if (!profile) {
      throw new NotFoundException('User profile not found');
    }

    await this.prisma.userProfile.update({
      where: { userId },
      data: {
        ...(dto.pushNotificationEnable !== undefined && {
          pushNotificationEnable: dto.pushNotificationEnable,
          // The customer's own choice: token registration no longer turns push on for them.
          pushPreferenceSetAt: new Date(),
        }),
        ...(dto.emailNotificationEnable !== undefined && {
          emailNotificationEnable: dto.emailNotificationEnable,
        }),
        ...(dto.transactionNotificationEnable !== undefined && {
          transactionNotificationEnable: dto.transactionNotificationEnable,
        }),
        ...(dto.loginNotificationEnable !== undefined && {
          loginNotificationEnable: dto.loginNotificationEnable,
        }),
        updatedAt: new Date(),
      },
    });

    return {};
  }

  getNotificationTypes() {
    return {
      data: Object.entries(NOTIFICATION_TYPE_LABELS).map(([value, label]) => ({
        value,
        label,
      })),
    };
  }

  async listNotifications(userId: string) {
    const notifications = await this.prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return { data: notifications };
  }

  private toPayoutAccountEntity(
    account: PayoutAccountRecord,
  ): PayoutAccountEntity {
    return new PayoutAccountEntity({
      id: account.id,
      bankName: account.bankName,
      accountName: account.accountName,
      accountNumber: account.accountNumber,
      phonePrefix: account.phonePrefix ?? '+234',
      paymentMethod:
        (account.methodType as PaymentMethodType | undefined) ??
        (account.paymentMethod?.methodType as PaymentMethodType | undefined) ??
        PaymentMethodType.BANK_TRANSFER,
      paymentMethodId: account.paymentMethodId,
      isDefault: account.isDefault,
      createdAt: account.createdAt,
    });
  }

  private toVirtualAccountResponse(account: {
    id: string;
    userId: string;
    currencyCode: string;
    accountNumber: string;
    accountName: string | null;
    bankName: string | null;
    provider: string | null;
    status: VirtualAccountStatus;
    createdAt: Date | null;
    lastActivityAt: Date | null;
  }) {
    return {
      id: account.id,
      userId: account.userId,
      currencyCode: account.currencyCode,
      accountNumber: account.accountNumber,
      accountName: account.accountName,
      bankName: account.bankName,
      provider: account.provider,
      status: account.status,
      createdAt: account.createdAt,
      lastActivityAt: account.lastActivityAt,
    };
  }

  private toMobileMoneyEntity(account: PayoutAccountRecord): MobileMoneyEntity {
    return new MobileMoneyEntity({
      id: account.id,
      bankName: account.bankName,
      accountName: account.accountName,
      accountNumber: account.accountNumber,
      phonePrefix: account.phonePrefix ?? '+234',
      paymentMethod:
        (account.methodType as PaymentMethodType | undefined) ??
        (account.paymentMethod?.methodType as PaymentMethodType | undefined) ??
        PaymentMethodType.MOBILE_MONEY,
      paymentMethodId: account.paymentMethodId,
      isDefault: account.isDefault,
      createdAt: account.createdAt,
    });
  }

  private async getUserPaymentContext(
    userId: string,
  ): Promise<UserPaymentContext> {
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: {
        countryCode: true,
        currencyCode: true,
        defaultCurrency: true,
        hasMobileMoneyAccount: true,
        hasVirtualAccount: true,
        fiatCurrencyConfigId: true,
      },
    });

    if (!profile) {
      throw new NotFoundException('User profile not found');
    }

    const countryCode = profile.countryCode.trim().toUpperCase();
    const currencyCode = profile.currencyCode || profile.defaultCurrency;

    // The customer's own config: a country can have several (one per currency).
    const fiatConfig = await findProfileFiatConfig(this.prisma, profile);

    if (!fiatConfig) {
      throw new BadRequestException(
        'Fiat currency is not configured for your country',
      );
    }

    return {
      countryCode,
      currencyCode: fiatConfig.currencyCode || currencyCode,
      phonePrefix: fiatConfig.phonePrefix ?? '+234',
      supportedMethods: this.parsePaymentMethods(fiatConfig.paymentMethods),
      hasVirtualAccount: profile.hasVirtualAccount,
      hasMobileMoneyAccount: profile.hasMobileMoneyAccount,
    };
  }
  //look a way to update the model so that the contstants of supported  country is in the database
  private parsePaymentMethods(raw: unknown): PlatformPaymentMethodSlug[] {
    if (!Array.isArray(raw)) {
      return [];
    }

    return raw.filter(
      (method): method is PlatformPaymentMethodSlug =>
        typeof method === 'string' &&
        PLATFORM_PAYMENT_METHOD_SLUGS.includes(
          method as PlatformPaymentMethodSlug,
        ),
    );
  }

  private supportsVirtualAccount(ctx: UserPaymentContext): boolean {
    return ctx.supportedMethods.includes('bank_transfer');
  }

  private supportsMobileMoney(ctx: UserPaymentContext): boolean {
    return ctx.supportedMethods.includes('mobile_money');
  }

  private normalizeMobileMoneyPhone(
    phone: string,
    phonePrefix: string,
  ): string {
    const digits = phone.replace(/\D/g, '');
    const prefixDigits = phonePrefix.replace(/\D/g, '');

    if (digits.startsWith(prefixDigits)) {
      return digits;
    }

    if (digits.startsWith('0')) {
      return `${prefixDigits}${digits.slice(1)}`;
    }

    return `${prefixDigits}${digits}`;
  }

  /**
   * B127, D-019 (B28.1 F4): the account holder's name for a provider account (virtual account, mobile money): the
   * verified (KYC) name, never the typed one. A 400 (`notVerifiedMessage`) without a verified identity; a 400 to
   * support, logged, if the stored name cannot be read. O(1).
   */
  private verifiedHolderName(
    userId: string,
    profile: VerifiedIdentityColumns | null | undefined,
    notVerifiedMessage: string,
    action: string,
  ): VerifiedName {
    return requireVerifiedIdentity(profile, notVerifiedMessage, {
      logger: this.logger,
      userId,
      action,
    });
  }

  /**
   * The verified (KYC) name, read from its stored parts (B26.2 N1). A 400 telling the customer to verify when the identity
   * is not verified or carries no name; a 400 to support, logged, when the stored name cannot be read (fail closed). O(1).
   */
  private async verifiedIdentityName(userId: string): Promise<VerifiedName> {
    const kyc = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: VERIFIED_IDENTITY_SELECT,
    });
    return this.verifiedHolderName(
      userId,
      kyc,
      'Verify your identity before adding a bank account',
      'Bank account',
    );
  }
}
