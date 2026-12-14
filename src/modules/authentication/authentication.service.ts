import {
  BadRequestException,
  ConflictException,
  type HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { API_MESSAGES } from '../../common/constants/api-messages';
import {
  AccountStatus,
  type Prisma,
  SessionAuthMethod,
  SessionScope,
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
  verifySecretOrDecoy,
  generateUserUid,
} from '../../utils/crypto.util';
import { bestEffort } from '../../utils/best-effort.util';
import {
  ForgotPasswordDto,
  PinSigninDto,
  ResetPasswordDto,
  SigninDto,
  SIGNUP_NAME_AMBIGUOUS,
  SignupDto,
  VerifySigninDto,
} from './dto/auth.dto';
import type { ClientContext } from '../../utils/request-context.util';
import {
  ACCOUNT_STATUS_FOR,
  signInSessionExpiry,
  supportSessionExpiry,
} from '../../utils/session.util';
import {
  formatUserName,
  signupNameFromFullName,
  signupNameFromLegacyParts,
  type SignupNameColumns,
} from '../../utils/user-name.util';
import {
  generatedUsername,
  isReservedUsername,
  USERNAME_MAX_ATTEMPTS,
} from '../../utils/username.util';
import {
  assertUsernameNotHeld,
  lockUsernames,
  UsernameHeldError,
} from '../../utils/username-hold.util';
import { uniqueViolationFields } from '../../utils/prisma-error.util';
import {
  type AccountState,
  lockAccountState,
  endDevicePush,
  lockActiveSessions,
  lockUserDevices,
} from '../../utils/row-locks.util';
import {
  type AgreementVersions,
  PlatformSettingsService,
} from '../../services/platform-settings/platform-settings.service';

import { OtpService } from '../../services/otp/otp.service';
import { INCORRECT_PIN_MESSAGE } from '../../common/guards/pin.guard';
import type { AuthRequest } from '../../common/types/guards.types';
import { PinAttemptService } from '../../common/security/pin-attempts.service';
const MAX_UID_ATTEMPTS = 5;

/** What a support-only sign-in answers (D-039): nothing about the account but a first name. */
export type SupportAuthResult = {
  accessToken: string;
  expiresAt: Date;
  scope: typeof SessionScope.SUPPORT;
  firstName: string;
};

/**
 * Why an account as it stands may not have a session of this scope; null when it may. That an account is restricted
 * (`ACCOUNT_RESTRICTED`, the app then offers support) is said only to somebody who has just shown its password, and of a
 * frozen account alone: a suspended one has no way in. O(1).
 */
function signInRefusal(
  account: AccountState | null,
  scope: SessionScope,
  hasShownPassword: boolean,
): HttpException | null {
  if (!account)
    return new UnauthorizedException(API_MESSAGES.UNABLE_TO_SIGN_IN);
  if (account.deletedAt !== null) {
    return new UnauthorizedException(API_MESSAGES.ACCOUNT_DELETED);
  }
  const { accountStatus } = account;
  if (accountStatus === ACCOUNT_STATUS_FOR[scope]) return null;
  if (accountStatus === AccountStatus.ACTIVE) {
    return new ConflictException({
      message: API_MESSAGES.ACCOUNT_OPEN,
      code: 'ACCOUNT_OPEN',
    });
  }
  return new UnauthorizedException({
    message: API_MESSAGES.UNABLE_TO_SIGN_IN,
    ...(accountStatus === AccountStatus.FROZEN && hasShownPassword
      ? { code: 'ACCOUNT_RESTRICTED' }
      : {}),
  });
}

/** A sign-up that lost a race it cannot resolve itself (see signup); nothing was written. */
const SIGNUP_RETRY_MESSAGE =
  'We could not create your account just now. Please try again.';

/** B28.1 F6: a sign-up sent an agreement version that is not the one in force (422). */
export const AGREEMENTS_OUT_OF_DATE =
  'The Terms and Conditions or Privacy Policy have been updated. Refresh to load the current versions, then accept them to continue.';

/** The agreement versions a sign-up stores: the server's current ones, for each the client accepted; null when not sent. */
type ConfirmedAgreements = {
  termsVersion: string | null;
  privacyVersion: string | null;
};

/**
 * B28.1 F6: the versions to store for what the client sent. Each sent version must equal the one in force; anything else
 * means the app showed an older document, so the sign-up is refused (422) and the app refreshes. Only the server's value
 * is stored. A legacy sign-up may send neither (shipped apps); SignupDto makes a fullName sign-up send both. Pure, O(1).
 */
export function confirmAgreements(
  sent: { termsVersion?: string; privacyVersion?: string },
  current: AgreementVersions,
): ConfirmedAgreements {
  const stale =
    (sent.termsVersion !== undefined &&
      sent.termsVersion !== current.termsVersion) ||
    (sent.privacyVersion !== undefined &&
      sent.privacyVersion !== current.privacyVersion);
  if (stale) throw new UnprocessableEntityException(AGREEMENTS_OUT_OF_DATE);
  return {
    termsVersion: sent.termsVersion === undefined ? null : current.termsVersion,
    privacyVersion:
      sent.privacyVersion === undefined ? null : current.privacyVersion,
  };
}

/**
 * The name columns for a sign-up (D-013), from whichever form SignupDto let through. The DTO already refuses both forms
 * together and neither; this refuses them again (400) rather than trust that, because a wrong split would be stored.
 */
function signupNameColumns(dto: SignupDto): SignupNameColumns {
  const legacy = dto.firstName !== undefined || dto.lastName !== undefined;
  if (dto.fullName !== undefined && !legacy) {
    return signupNameFromFullName(dto.fullName);
  }
  if (dto.fullName === undefined && dto.firstName && dto.lastName) {
    return signupNameFromLegacyParts(dto.firstName, dto.lastName);
  }
  throw new BadRequestException(
    dto.fullName !== undefined && legacy
      ? SIGNUP_NAME_AMBIGUOUS
      : 'Send fullName, or firstName and lastName',
  );
}

export type { AuthResult };

@Injectable()
export class AuthenticationService {
  private readonly logger = new Logger(AuthenticationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly otpService: OtpService,
    private readonly mailService: MailService,
    private readonly pinAttempts: PinAttemptService,
    private readonly platformSettings: PlatformSettingsService,
  ) {}

  /**
   * D-013: the name arrives as fullName or as the legacy firstName + lastName (SignupDto refuses both, and neither), and
   * the username is the client's (legacy) or generated. A generated username is never looked up first: the insert is
   * tried and the unique index decides, so two simultaneous sign-ups with one name cannot both take it, and the answer
   * never says whether a given username exists. At most USERNAME_MAX_ATTEMPTS inserts, each O(1) work besides the
   * database; a client-chosen username gets one.
   *
   * The email, phone and chosen-username pre-check gives the usual 409s; the unique indexes on users.email and username
   * (B165) decide when two sign-ups race past it, and their violations get the same 409s. B28.2 N2: only a VERIFIED phone
   * is refused ("phone number already registered"); a number other accounts merely typed belongs to whoever verifies
   * it (ProfileService.verifyPhoneNumber), so a sign-up is never blocked by a squatter. B28.2 N5: a username released
   * less than 30 days ago is "username already taken" too (username_holds); a generated one is simply redrawn, as is
   * one that happens to contain a reserved word.
   */
  async signup(
    dto: SignupDto,
    context: ClientContext,
  ): Promise<{ message: string; user: UserAuthEntity }> {
    const email = dto.email;
    // SignupDto already turned the phone into E.164 digits (B166, e164Digits); the unique index compares that form.
    const phone = dto.phone;
    const name = signupNameColumns(dto);
    const chosenUsername = dto.username ?? null;

    const { currencyCode, country, countryCode } =
      await this.resolveCountryCode(dto.country_id);
    const agreements =
      dto.termsVersion === undefined && dto.privacyVersion === undefined
        ? { termsVersion: null, privacyVersion: null }
        : confirmAgreements(
            dto,
            await this.platformSettings.currentAgreementVersions(),
          );

    const existing = await this.prisma.user.findFirst({
      where: {
        OR: [
          { email },
          { phone, phoneVerified: true },
          ...(chosenUsername === null ? [] : [{ username: chosenUsername }]),
        ],
      },
      select: { email: true, username: true, phone: true },
    });

    if (existing) {
      if (existing.email === email) {
        throw new ConflictException('email already registered');
      }
      if (chosenUsername !== null && existing.username === chosenUsername) {
        throw new ConflictException('username already taken');
      }
      throw new ConflictException('phone number already registered');
    }

    const passwordHash = await hashSecret(dto.password);
    const pinHash = await hashSecret(dto.pin);
    const uid = await this.createUniqueUid();
    const now = new Date();
    // D-019: a generated username carries no part of the name.
    const generates = chosenUsername === null;

    for (let attempt = 0; attempt < USERNAME_MAX_ATTEMPTS; attempt++) {
      const username = generates
        ? generatedUsername(randomInt)
        : chosenUsername;
      // A random suffix can spell a reserved word ("user" + "vice..." is "uservice..."): draw again.
      if (generates && isReservedUsername(username)) continue;
      try {
        const user = await this.createSignupUser({
          uid,
          email,
          phone,
          passwordHash,
          pinHash,
          now,
          name,
          username,
          termsVersion: agreements.termsVersion,
          privacyVersion: agreements.privacyVersion,
          profile: {
            country,
            countryCode,
            currencyCode,
            invitationCode: dto.invitationCode ?? null,
            fiatCurrencyConfigId: dto.country_id,
          },
          ipAddress: context.ipAddress,
        });
        return {
          message: API_MESSAGES.SIGNUP_SUCCESS,
          user: UserAuthEntity.from(user),
        };
      } catch (error) {
        if (error instanceof UsernameHeldError) {
          if (generates) continue;
          throw new ConflictException('username already taken');
        }
        // No readable fields (not a unique violation, or one without metadata): rethrown, so a 500 (prisma-error.util).
        const fields = uniqueViolationFields(error);
        if (fields === null) throw error;
        if (fields.includes('email')) {
          throw new ConflictException('email already registered');
        }
        if (fields.includes('username')) {
          if (generates) continue;
          throw new ConflictException('username already taken');
        }
        // uid (createUniqueUid checked it a moment ago) or wallet_ref_id: a race lost with odds near zero.
        this.logger.warn(
          `Sign-up lost a unique-key race on ${fields.join(', ')}; the client may retry`,
        );
        throw new ServiceUnavailableException(SIGNUP_RETRY_MESSAGE);
      }
    }

    // Only a generated username gets here: every candidate was taken (see USERNAME_MAX_ATTEMPTS).
    this.logger.warn(
      `Sign-up found no free username in ${USERNAME_MAX_ATTEMPTS} attempts; the client may retry`,
    );
    throw new ServiceUnavailableException(SIGNUP_RETRY_MESSAGE);
  }

  /**
   * One sign-up insert: the user, the profile and both audit rows, together or not at all. A username is claimed under
   * its advisory lock and refused while held (UsernameHeldError, B28.2 N5). The phone goes in unverified (B28.2 N2).
   */
  private createSignupUser(input: {
    uid: string;
    email: string;
    phone: string;
    passwordHash: string;
    pinHash: string;
    now: Date;
    name: SignupNameColumns;
    username: string | null;
    termsVersion: string | null;
    privacyVersion: string | null;
    profile: {
      country: string;
      countryCode: string;
      currencyCode: string;
      invitationCode: string | null;
      fiatCurrencyConfigId: string;
    };
    ipAddress: string | undefined;
  }): Promise<User> {
    const { now, ipAddress } = input;
    return this.prisma.$transaction(async (tx) => {
      if (input.username !== null) {
        await lockUsernames(tx, [input.username]);
        await assertUsernameNotHeld(tx, input.username, null, now);
      }
      const created = await tx.user.create({
        data: {
          uid: input.uid,
          email: input.email,
          phone: input.phone,
          passwordHash: input.passwordHash,
          pinHash: input.pinHash,
          pinCreatedAt: now,
          fullName: input.name.fullName,
          firstName: input.name.firstName,
          lastName: input.name.lastName,
          username: input.username,
          termsVersion: input.termsVersion,
          termsAcceptedAt: input.termsVersion === null ? null : now,
          privacyVersion: input.privacyVersion,
          privacyAcceptedAt: input.privacyVersion === null ? null : now,
          lastActiveAt: now,
          profile: {
            create: {
              ...input.profile,
              defaultCurrency: input.profile.currencyCode,
              state: '--',
            },
          },
        },
      });

      await tx.userAuditLog.create({
        data: {
          userId: created.id,
          action: 'USER_SIGNUP',
          description: 'Account created',
          ipAddress,
        },
      });

      await tx.userAuditLog.create({
        data: {
          userId: created.id,
          action: 'PIN_CREATED',
          description: 'Transaction PIN created',
          ipAddress,
        },
      });

      return created;
    });
  }

  async signin(
    dto: SigninDto,
    context: ClientContext,
  ): Promise<{ message: string; userId: string }> {
    const user = await this.validateSigninCredentials(
      dto.email,
      dto.password,
      dto.supportOnly ? SessionScope.SUPPORT : SessionScope.FULL,
    );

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
  ): Promise<AuthResult | SupportAuthResult> {
    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
    });

    if (!user) {
      throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
    }

    // B258: a deleted or restricted account is told so only once the code is right: openSession refuses it.
    // if test user skip otp. Never for a support-only session: nothing but the code shows who asks (B60).
    if (user.isTestUser && !dto.supportOnly) {
      return this.openSession(
        user,
        context,
        'USER_SIGNIN',
        SessionAuthMethod.OTP,
      );
    }

    const otp = await this.otpService.verifySignInCode(user.id, dto.code);
    // B63: the code is spent before the session exists, so two requests racing with one code get one session.
    if (!otp || !(await this.otpService.consume(otp.id))) {
      throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
    }

    if (dto.supportOnly) return this.openSupportSession(user, context);

    // Password + email code is the proof that unlocks PIN sign-in (B20).
    await this.pinAttempts.clearSignInLock(user.id);

    return this.openSession(
      user,
      context,
      'USER_SIGNIN',
      SessionAuthMethod.OTP,
    );
  }

  /**
   * B258: an unknown email, a deleted account and a wrong password get one answer after the same work. What is wrong with
   * the account is said only to somebody who knows its password.
   */
  private async validateSigninCredentials(
    email: string,
    password: string,
    scope: SessionScope,
  ): Promise<User> {
    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    const passwordValid = await verifySecretOrDecoy(
      password,
      user?.passwordHash,
    );
    if (!user || !passwordValid) {
      throw new UnauthorizedException(API_MESSAGES.INVALID_CREDENTIALS);
    }

    const refusal = signInRefusal(user, scope, true);
    if (refusal) throw refusal;

    return user;
  }

  /**
   * Opens the locked app (D-031) on the session it already has: no new session, no audit row. AuthGuard has already
   * refused a dead session and counted this as activity. The lockout is verifyForUnlock's.
   */
  async unlock(
    { user, session }: Pick<AuthRequest, 'user' | 'session'>,
    pin: string,
  ): Promise<{ data: { expiresAt: Date } }> {
    // AuthGuard lets no session without an expiry through; the column is nullable.
    const { expiresAt } = session;
    if (!expiresAt) throw new UnauthorizedException();
    if (!user.pinHash) {
      throw new BadRequestException(API_MESSAGES.NO_PIN_SET);
    }
    const valid = await this.pinAttempts.verifyForUnlock(
      {
        id: user.id,
        pinHash: user.pinHash,
        pinSignInLockedAt: user.pinSignInLockedAt,
      },
      pin,
    );
    if (!valid) throw new UnauthorizedException(INCORRECT_PIN_MESSAGE);
    return { data: { expiresAt } };
  }

  /**
   * `replacedToken` is the session token the phone still holds, if it sent one: that session ends with this sign-in.
   * Only the token can name it. "The session on this device" cannot: two phones of one model and app version share a
   * device row (B12, B288), so ending by device would sign the other phone out.
   */
  async signinWithPin(
    dto: PinSigninDto,
    context: ClientContext,
    replacedToken: string | null,
  ): Promise<AuthResult> {
    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
    });

    if (!user?.pinHash) {
      throw new UnauthorizedException(API_MESSAGES.INVALID_CREDENTIALS);
    }

    // The PIN sign-in counter and hard lock (B20), separate from the money-PIN check. B258: a deleted account is told so
    // by openSession, once the PIN is right.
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

    return this.openSession(
      user,
      context,
      'USER_SIGNIN_PIN',
      SessionAuthMethod.PIN,
      replacedToken,
    );
  }

  /**
   * B258: everything about the account happens after the answer, so neither the words nor the time say whether there is
   * one. A mail that could not be sent is therefore only logged: saying so would say the account exists.
   */
  forgotPassword(
    dto: ForgotPasswordDto,
    context: ClientContext,
  ): { message: string } {
    void bestEffort(this.logger, 'Sending a password reset code', () =>
      this.sendPasswordResetCode(dto.email, context),
    );
    return { message: API_MESSAGES.OTP_EMAIL_ACK };
  }

  private async sendPasswordResetCode(
    email: string,
    context: ClientContext,
  ): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { email, deletedAt: null },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        otherName: true,
        accountStatus: true,
      },
    });

    if (!user || user.accountStatus !== AccountStatus.ACTIVE) return;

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
      return;
    }

    await this.prisma.userAuditLog.create({
      data: {
        userId: user.id,
        action: 'PASSWORD_RESET_REQUESTED',
        description: 'Password reset code sent',
        ipAddress: context.ipAddress,
      },
    });
  }

  async resetPassword(
    dto: ResetPasswordDto,
    context: ClientContext,
  ): Promise<{ message: string }> {
    const user = await this.prisma.user.findUnique({
      where: {
        email: dto.email,
        deletedAt: null,
        accountStatus: AccountStatus.ACTIVE,
      },
      select: { id: true },
    });

    // B258: without an account the same work is done, for the same answer.
    const otp = await this.otpService.verifyPasswordResetCode(
      user?.id ?? null,
      dto.code,
    );
    if (!user || !otp) {
      throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
    }

    const passwordHash = await createPasswordHash(dto.newPassword);

    await this.prisma.$transaction(async (tx) => {
      // B63: spend the code in the same transaction as the reset, so one code resets the password once.
      if (!(await this.otpService.consume(otp.id, tx))) {
        throw new BadRequestException(API_MESSAGES.INVALID_VERIFICATION_CODE);
      }

      const updated = await tx.user.update({
        where: { id: user.id },
        data: { passwordHash },
        select: { passwordHash: true },
      });

      // L6: no hashing in here; this transaction holds the claimed code's row. The hash was made before it began, and
      // re-hashing the new password against the value just written could only fail if the database changed that value,
      // which an exact comparison shows as well.
      if (updated.passwordHash !== passwordHash) {
        this.logger.error(`password reset did not persist for user ${user.id}`);
        throw new BadRequestException(
          'Unable to update password. Please try again.',
        );
      }

      await lockActiveSessions(tx, user.id);
      await tx.userSession.updateMany({
        where: {
          userId: user.id,
          status: SessionStatus.ACTIVE,
        },
        data: { status: SessionStatus.REVOKED },
      });
      // Every phone's, one whose session had already run out included.
      await endDevicePush(tx, user.id);

      await tx.userAuditLog.create({
        data: {
          userId: user.id,
          action: 'PASSWORD_RESET_COMPLETED',
          description: 'Password reset via app code',
          ipAddress: context.ipAddress,
        },
      });
    });

    await this.otpService.clearUnverifiedSignInCodes(user.id);

    return { message: API_MESSAGES.PASSWORD_UPDATED };
  }

  /**
   * The end of every sign-in: the session, its device, `lastActiveAt` and the "Signed in" audit row, together or not at
   * all. Refuses (401) an account that is deleted or not active.
   *
   * B218: that is decided on the user row as it stands under its lock, not on the caller's `user`, read before the PIN or
   * code check. Account deletion writes the user row first and revokes the active sessions after (deleteAccount), so:
   * - deletion got the row first: this waits for its commit, sees `deletedAt` and refuses, and nothing is written;
   * - this got the row first: deletion waits for this commit, and the sessions it then looks up (a new statement, so a
   *   new snapshot under READ COMMITTED) include the one opened here, which it revokes.
   * Lock order steps 4, 5 (the replaced session), 6 (utils/row-locks.util.ts). Deletion's profile lock (step 2) is never needed here.
   */
  private async openSession(
    user: User,
    context: ClientContext,
    action: 'USER_SIGNIN' | 'USER_SIGNIN_PIN',
    authMethod: SessionAuthMethod,
    replacedToken: string | null = null,
  ): Promise<AuthResult> {
    const accessToken = createSessionToken();
    const now = new Date();
    const expiresAt = signInSessionExpiry(now);

    await this.prisma.$transaction(async (tx) => {
      // B206: FOR NO KEY UPDATE, so a device sign-out that holds the devices recordDevice waits for can still write its
      // audit row (a foreign-key share of the user row).
      const account = await lockAccountState(tx, user.id);
      const hasShownPassword = action === 'USER_SIGNIN' && !user.isTestUser;
      const refusal = signInRefusal(
        account,
        SessionScope.FULL,
        hasShownPassword,
      );
      if (refusal) throw refusal;

      await tx.user.update({
        where: { id: user.id },
        data: { lastActiveAt: now },
      });

      // The phone's push token stays: the same phone goes on with the new session.
      if (replacedToken !== null) {
        await tx.userSession.updateMany({
          where: {
            userId: user.id,
            sessionTokenHash: hashSessionToken(replacedToken),
            status: { not: SessionStatus.REVOKED },
          },
          data: { status: SessionStatus.REVOKED },
        });
      }

      const deviceRecordId = context.deviceId
        ? await this.recordDevice(tx, user.id, context.deviceId, context, now)
        : undefined;

      await tx.userSession.create({
        data: {
          userId: user.id,
          deviceId: deviceRecordId,
          sessionTokenHash: hashSessionToken(accessToken),
          ipAddress: context.ipAddress,
          userAgent: context.userAgent,
          platform: context.platform,
          authMethod,
          expiresAt,
          lastActiveAt: now,
        },
      });

      await tx.userAuditLog.create({
        data: {
          userId: user.id,
          action,
          description: 'Signed in',
          ipAddress: context.ipAddress,
        },
      });
    });

    return AuthResultEntity.create(accessToken, expiresAt, user);
  }

  /**
   * D-039: the end of a support-only sign-in: the session and its line in the customer's log, and nothing else. No device row,
   * no `lastActiveAt`, no PIN lock lifted: none of what the withdrawal holds and PIN sign-in look at moves.
   *
   * The account is judged under the user row's lock, as in openSession. A change of its status takes that lock first and ends
   * the sessions after (AdminCustomersService.changeStatus): it either came first, and is seen here, or waits and then ends
   * the session made here. Lock order step 4.
   */
  private async openSupportSession(
    user: User,
    context: ClientContext,
  ): Promise<SupportAuthResult> {
    const accessToken = createSessionToken();
    const expiresAt = supportSessionExpiry(new Date());
    const scope = SessionScope.SUPPORT;

    await this.prisma.$transaction(async (tx) => {
      const account = await lockAccountState(tx, user.id);
      const refusal = signInRefusal(account, scope, true);
      if (refusal) throw refusal;

      await tx.userSession.create({
        data: {
          userId: user.id,
          sessionTokenHash: hashSessionToken(accessToken),
          ipAddress: context.ipAddress,
          userAgent: context.userAgent,
          platform: context.platform,
          authMethod: SessionAuthMethod.OTP,
          scope,
          expiresAt,
        },
      });
      await tx.userAuditLog.create({
        data: {
          userId: user.id,
          action: 'USER_SIGNIN_SUPPORT',
          description: 'Signed in to support only',
          ipAddress: context.ipAddress,
        },
      });
    });

    return { accessToken, expiresAt, scope, firstName: user.firstName };
  }

  /**
   * Marks the device signed in from as the customer's current one, adding it if new; returns its row id. Call with the
   * user row locked (B30): sign-ins of one customer then take turns, so two first sign-ins cannot both count 0 devices
   * and both become the first device. O(k log k) for k devices.
   */
  private async recordDevice(
    tx: Prisma.TransactionClient,
    userId: string,
    deviceId: string,
    { deviceName, platform }: ClientContext,
    now: Date,
  ): Promise<string> {
    const deviceCount = await lockUserDevices(tx, userId);
    // The first device is exempt from the new-device withdrawal hold (WithdrawalHoldGuard).
    const isFirstDevice = deviceCount === 0;

    if (!isFirstDevice) {
      await tx.userDevice.updateMany({
        where: { userId },
        data: { isCurrent: false },
      });
    }

    const seen = { deviceName, platform, lastSeenAt: now, isCurrent: true };
    const device = await tx.userDevice.upsert({
      where: { userId_deviceId: { userId, deviceId } },
      create: { ...seen, deviceId, userId, isFirstDevice },
      update: seen,
      select: { id: true },
    });
    return device.id;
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

    // B28.1: a transient failure to allocate, not a conflict with anything the client sent: retryable, so 503.
    this.logger.warn(
      `Sign-up found no free user id in ${MAX_UID_ATTEMPTS} attempts; the client may retry`,
    );
    throw new ServiceUnavailableException(
      'could not allocate user id, try again',
    );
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
