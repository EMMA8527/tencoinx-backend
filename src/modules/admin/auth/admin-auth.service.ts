import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { normalizeIp } from '@nestjs/throttler/dist/ip';
import { AdminStatus, type Prisma } from '@prisma/client';
import type { AdminClient } from '../../../common/admin/admin-client';
import { identityKeysFromEnv } from '../../../config/env.config';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  createPasswordHash,
  createSessionToken,
  hashSessionToken,
  verifySecret,
} from '../../../utils/crypto.util';
import type { AdminActor, SignedInContext } from '../access/admin-access';
import { AdminAudit, type AuditContext } from '../audit/admin-audit.service';
import {
  AdminLockedException,
  challengeEnded,
  conflict,
  invalidLogin,
  sessionEnded,
} from '../shared/admin-errors';
import { lockAdminRows } from '../shared/admin-locks';
import {
  type AttemptLimit,
  CHALLENGE_MS,
  KNOWN_ADDRESS_MS,
  LIMITS,
  MAX_CHALLENGE_ATTEMPTS,
  MAX_STEP_UP_FAILURES,
  STEP_UP_MS,
} from './admin-auth.constants';
import { AdminLimits } from './admin-limits.service';
import { AdminLinks } from './admin-links.service';
import { AdminSessions } from './admin-sessions.service';
import { assertStrongPassword } from './password-policy';
import { newRecoveryCodes, recoveryCodeHash } from './recovery-codes';
import {
  base32,
  matchTotp,
  newTotpSecret,
  otpauthUrl,
  TOTP_CODE,
} from './totp';
import {
  needsReseal,
  openTotpSecret,
  sealTotpSecret,
  type TotpKeys,
  totpKeysFrom,
} from './totp-seal';

/** A hash of nothing anybody knows, checked when there is no account, so that an unknown email takes as long as a known one. */
const NOBODYS_PASSWORD = createPasswordHash(createSessionToken());

/** How many of an admin's recent addresses are read to see whether one is known. */
const KNOWN_ADDRESSES_READ = 200;

export type Me = {
  id: string;
  name: string;
  email: string;
  role: { id: string; name: string };
  permissions: string[];
  stepUpUntil: string | null;
  lastLoginAt: string | null;
};

type LoginAnswer = {
  status: 'CODE_REQUIRED' | 'SETUP_REQUIRED';
  challenge: string;
  expiresInSeconds: number;
  setup?: { secret: string; otpauthUrl: string };
};

/** Signing in, the authenticator, passwords and links (docs-admin-design.md, section 2, rules 2, 3 and 7). */
@Injectable()
export class AdminAuthService implements OnModuleInit {
  private readonly logger = new Logger(AdminAuthService.name);
  private readonly keys: TotpKeys = totpKeysFrom(identityKeysFromEnv());

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: AdminSessions,
    private readonly limits: AdminLimits,
    private readonly links: AdminLinks,
    private readonly audit: AdminAudit,
  ) {}

  /**
   * After a key change (the new key first in IDENTITY_ENCRYPTION_KEYS) every stored secret is sealed again with it, before
   * the old key is taken away. O(admins), a handful.
   */
  async onModuleInit(): Promise<void> {
    const admins = await this.prisma.adminUser.findMany({
      where: { totpSecretEnc: { not: null } },
      select: { id: true, totpSecretEnc: true },
    });
    for (const { id, totpSecretEnc: stored } of admins) {
      if (stored === null || !needsReseal(this.keys, stored)) continue;
      try {
        const secret = openTotpSecret(this.keys, stored, id);
        await this.prisma.adminUser.updateMany({
          where: { id, totpSecretEnc: stored },
          data: { totpSecretEnc: sealTotpSecret(this.keys, secret, id) },
        });
      } catch (error) {
        this.logger.error(
          `Admin ${id} cannot sign in: ${error instanceof Error ? error.message : 'unknown error'}. Reset their authenticator, or put the old key back.`,
        );
      }
    }
  }

  /**
   * The password. Whatever is wrong, the work, the words and the counters are the same: an unknown email, a wrong password
   * and an account that is not active cannot be told apart. Lockouts are counted on the email typed, known or not.
   */
  async login(
    { email, password }: { email: string; password: string },
    client: AdminClient,
  ): Promise<LoginAnswer> {
    const address = addressKey(client);
    const pair = `${email}|${address}`;
    await this.claim(LIMITS.loginAddress, address, client, 'sign-in');
    await this.claim(LIMITS.loginPair, pair, client, 'sign-in');

    const admin = await this.prisma.adminUser.findUnique({ where: { email } });
    const wait = await this.limits.count(LIMITS.loginAccount, email);
    if (wait !== null && !(await this.isKnownAddress(admin?.id, client))) {
      await this.refusedByLimit(LIMITS.loginAccount, client, 'sign-in');
      throw new AdminLockedException(wait);
    }

    const right = await verifySecret(
      password,
      admin?.passwordHash ?? (await NOBODYS_PASSWORD),
    );
    if (
      !right ||
      admin?.status !== AdminStatus.ACTIVE ||
      admin.passwordHash === null
    ) {
      await this.audit.recordRefusal(
        { actor: admin, client },
        {
          action: 'auth.login',
          resource: 'session',
          description:
            'Sign-in refused: wrong email or password, or the account is not active',
          result: 'failure',
        },
      );
      throw invalidLogin();
    }
    await this.limits.clear(this.prisma, LIMITS.loginPair, pair);
    await this.limits.giveBack(LIMITS.loginAddress, address);
    await this.limits.giveBack(LIMITS.loginAccount, email);

    const challenge = createSessionToken();
    const secret = admin.totpSecretEnc === null ? newTotpSecret() : null;
    await this.prisma.$transaction(async (tx) => {
      await lockAdminRows(tx, [admin.id]);
      const current = await tx.adminUser.findUniqueOrThrow({
        where: { id: admin.id },
      });
      // Disabled, or the password or authenticator changed, while the password was being checked.
      if (
        current.status !== AdminStatus.ACTIVE ||
        current.passwordHash !== admin.passwordHash ||
        current.totpSecretEnc !== admin.totpSecretEnc
      ) {
        throw invalidLogin();
      }
      await tx.adminLoginChallenge.create({
        data: {
          adminId: admin.id,
          tokenHash: hashSessionToken(challenge),
          setupSecretEnc: secret && sealTotpSecret(this.keys, secret, admin.id),
          expiresAt: new Date(Date.now() + CHALLENGE_MS),
        },
      });
      await this.audit.record(
        tx,
        { actor: admin, client },
        {
          action: 'auth.password_accepted',
          resource: 'session',
          description: secret
            ? 'Password accepted; an authenticator must be set up'
            : 'Password accepted; waiting for the code',
        },
      );
    });
    return {
      status: secret ? 'SETUP_REQUIRED' : 'CODE_REQUIRED',
      challenge,
      expiresInSeconds: CHALLENGE_MS / 1000,
      ...(secret
        ? {
            setup: {
              secret: base32(secret),
              otpauthUrl: otpauthUrl(base32(secret), admin.email),
            },
          }
        : {}),
    };
  }

  /**
   * The code. One challenge, one admin, five tries, one session. The code is checked and used up with the admin's row
   * locked: a code sent twice at once works once, and a session cannot appear beside a disable or a password change.
   */
  async verifyLogin(
    { challenge: token, code }: { challenge: string; code: string },
    client: AdminClient,
  ): Promise<{
    token: string;
    expiresAt: string;
    admin: Me;
    recoveryCodes?: string[];
  }> {
    const address = addressKey(client);
    await this.claim(LIMITS.codeAddress, address, client, 'sign-in code');

    const now = new Date();
    const tokenHash = hashSessionToken(token);
    // The try is counted before the code is looked at, so tries sent at once cannot share a place.
    const { count } = await this.prisma.adminLoginChallenge.updateMany({
      where: {
        tokenHash,
        usedAt: null,
        expiresAt: { gt: now },
        attempts: { lt: MAX_CHALLENGE_ATTEMPTS },
      },
      data: { attempts: { increment: 1 } },
    });
    if (count !== 1) throw challengeEnded();
    const { id: challengeId, adminId } =
      await this.prisma.adminLoginChallenge.findUniqueOrThrow({
        where: { tokenHash },
        select: { id: true, adminId: true },
      });

    const pair = `${adminId}|${address}`;
    await this.claim(LIMITS.codePair, pair, client, 'sign-in code');
    const wait = await this.limits.count(LIMITS.codeAccount, adminId);
    if (wait !== null && !(await this.isKnownAddress(adminId, client))) {
      await this.refusedByLimit(LIMITS.codeAccount, client, 'sign-in code');
      throw new AdminLockedException(wait);
    }

    const opened = await this.prisma.$transaction(async (tx) => {
      await lockAdminRows(tx, [adminId]);
      const admin = await tx.adminUser.findUniqueOrThrow({
        where: { id: adminId },
        include: { role: true },
      });
      const challenge = await tx.adminLoginChallenge.findUniqueOrThrow({
        where: { id: challengeId },
      });
      // Used by a twin request, or ended by a change to the account (AdminSessions.endAll).
      if (challenge.usedAt !== null || admin.status !== AdminStatus.ACTIVE) {
        throw challengeEnded();
      }
      const proof = await this.checkCode(
        tx,
        admin,
        challenge.setupSecretEnc,
        code,
        now,
      );
      if (!proof) return { admin, session: null } as const;

      await tx.adminLoginChallenge.update({
        where: { id: challengeId },
        data: { usedAt: now, setupSecretEnc: null },
      });
      // A code from the authenticator is as fresh as a step-up one. A recovery code is not from the authenticator.
      const session = await this.sessions.open(
        tx,
        adminId,
        client,
        now,
        proof.kind !== 'recovery',
      );
      await tx.adminUser.update({
        where: { id: adminId },
        data: { lastLoginAt: now },
      });
      await this.audit.record(
        tx,
        { actor: admin, client },
        {
          action: 'auth.login',
          resource: 'session',
          resourceId: session.sessionId,
          description: {
            setup: 'Signed in and set up an authenticator',
            totp: 'Signed in',
            recovery: 'Signed in with a recovery code',
          }[proof.kind],
        },
      );
      return { admin, session, proof } as const;
    });

    const { admin, session } = opened;
    if (!session) {
      await this.audit.recordRefusal(
        { actor: admin, client },
        {
          action: 'auth.login',
          resource: 'session',
          description: 'Sign-in refused: wrong code after the right password',
          result: 'failure',
        },
      );
      throw invalidLogin();
    }
    await this.limits.clear(this.prisma, LIMITS.codePair, pair);
    await this.limits.giveBack(LIMITS.codeAddress, address);
    await this.limits.giveBack(LIMITS.codeAccount, adminId);
    const { proof } = opened;
    return {
      token: session.token,
      expiresAt: session.expiresAt.toISOString(),
      admin: meOf({
        ...admin,
        permissions: admin.role.permissions,
        lastLoginAt: now,
        steppedUpAt: proof.kind === 'recovery' ? null : now,
      }),
      ...(proof.kind === 'setup' ? { recoveryCodes: proof.recoveryCodes } : {}),
    };
  }

  /** Call with the admin's row locked. What the code proved, used up; null when it is wrong. */
  private async checkCode(
    tx: Prisma.TransactionClient,
    admin: {
      id: string;
      totpSecretEnc: string | null;
      totpLastStep: number | null;
    },
    setupSecretEnc: string | null,
    code: string,
    now: Date,
  ): Promise<
    | { kind: 'totp' }
    | { kind: 'recovery' }
    | { kind: 'setup'; recoveryCodes: string[] }
    | null
  > {
    if (setupSecretEnc !== null) {
      // Another sign-in set one up first. This secret must not replace it.
      if (admin.totpSecretEnc !== null) throw challengeEnded();
      const step = matchTotp(
        openTotpSecret(this.keys, setupSecretEnc, admin.id),
        code,
        now,
        null,
      );
      if (step === null) return null;
      await tx.adminUser.update({
        where: { id: admin.id },
        data: {
          totpSecretEnc: setupSecretEnc,
          totpConfirmedAt: now,
          totpLastStep: step,
        },
      });
      return {
        kind: 'setup',
        recoveryCodes: await this.replaceRecoveryCodes(tx, admin.id),
      };
    }
    if (admin.totpSecretEnc === null) throw challengeEnded();
    if (TOTP_CODE.test(code)) {
      return (await this.useTotp(tx, admin, code, now))
        ? { kind: 'totp' }
        : null;
    }
    const codeHash = recoveryCodeHash(code);
    if (codeHash === null) return null;
    const { count } = await tx.adminRecoveryCode.updateMany({
      where: { adminId: admin.id, codeHash, usedAt: null },
      data: { usedAt: now },
    });
    return count === 1 ? { kind: 'recovery' } : null;
  }

  /** Takes a code from the authenticator once. The WHERE says it again, for a caller that forgot the lock. */
  private async useTotp(
    tx: Prisma.TransactionClient,
    admin: {
      id: string;
      totpSecretEnc: string | null;
      totpLastStep: number | null;
    },
    code: string,
    now: Date,
  ): Promise<boolean> {
    if (admin.totpSecretEnc === null) return false;
    const secret = openTotpSecret(this.keys, admin.totpSecretEnc, admin.id);
    const step = matchTotp(secret, code, now, admin.totpLastStep);
    if (step === null) return false;
    const { count } = await tx.adminUser.updateMany({
      where: {
        id: admin.id,
        OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }],
      },
      data: { totpLastStep: step },
    });
    return count === 1;
  }

  private async replaceRecoveryCodes(
    tx: Prisma.TransactionClient,
    adminId: string,
  ): Promise<string[]> {
    const { codes, hashes } = newRecoveryCodes();
    await tx.adminRecoveryCode.deleteMany({ where: { adminId } });
    await tx.adminRecoveryCode.createMany({
      data: hashes.map((codeHash) => ({ adminId, codeHash })),
    });
    return codes;
  }

  me(actor: AdminActor): Me {
    return meOf(actor);
  }

  async logout({ actor, client }: SignedInContext): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.adminSession.updateMany({
        where: { id: actor.sessionId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'signed out' },
      });
      if (count === 0) return;
      await this.audit.record(
        tx,
        { actor, client },
        {
          action: 'auth.logout',
          resource: 'session',
          resourceId: actor.sessionId,
          description: 'Signed out',
        },
      );
    });
  }

  /**
   * A fresh code for sensitive actions. Five wrong ones in a row end the session: whoever is guessing then needs the
   * password again, and the real admin only signs in once more.
   */
  async stepUp(
    context: SignedInContext,
    code: string,
  ): Promise<{ stepUpUntil: string }> {
    const { actor } = context;
    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      await lockAdminRows(tx, [actor.id]);
      const { count } = await tx.adminSession.updateMany({
        where: { id: actor.sessionId, revokedAt: null },
        data: { failedStepUps: { increment: 1 } },
      });
      if (count !== 1) throw sessionEnded();
      const admin = await tx.adminUser.findUniqueOrThrow({
        where: { id: actor.id },
      });
      if (admin.status !== AdminStatus.ACTIVE) throw sessionEnded();
      if (await this.useTotp(tx, admin, code, now)) {
        await tx.adminSession.update({
          where: { id: actor.sessionId },
          data: { steppedUpAt: now, failedStepUps: 0 },
        });
        await this.audit.record(tx, context, {
          action: 'auth.step_up',
          resource: 'session',
          resourceId: actor.sessionId,
          description: 'Confirmed with an authenticator code',
        });
        return 'right' as const;
      }
      const { count: ended } = await tx.adminSession.updateMany({
        where: {
          id: actor.sessionId,
          failedStepUps: { gte: MAX_STEP_UP_FAILURES },
        },
        data: { revokedAt: now, revokedReason: 'wrong step-up codes' },
      });
      await this.audit.record(tx, context, {
        action: 'auth.step_up',
        resource: 'session',
        resourceId: actor.sessionId,
        description: ended
          ? 'Wrong authenticator code; too many, so the session was ended'
          : 'Wrong authenticator code',
        result: 'failure',
      });
      return ended ? ('ended' as const) : ('wrong' as const);
    });
    if (result === 'ended') throw sessionEnded();
    if (result === 'wrong') throw invalidLogin();
    return { stepUpUntil: new Date(now.getTime() + STEP_UP_MS).toISOString() };
  }

  async invitation(token: string, client: AdminClient) {
    await this.claim(LIMITS.linkAddress, addressKey(client), client, 'link');
    const { admin, expiresAt } = await this.links.find(token, 'INVITATION');
    return {
      email: admin.email,
      name: admin.name,
      roleName: admin.role.name,
      expiresAt: expiresAt.toISOString(),
    };
  }

  acceptInvitation(
    dto: { token: string; password: string },
    client: AdminClient,
  ): Promise<void> {
    return this.setPasswordByLink(dto, 'INVITATION', client);
  }

  resetPassword(
    dto: { token: string; password: string },
    client: AdminClient,
  ): Promise<void> {
    return this.setPasswordByLink(dto, 'PASSWORD_RESET', client);
  }

  /** The link proves the email, never the authenticator: signing in afterwards still asks for a code. */
  private async setPasswordByLink(
    { token, password }: { token: string; password: string },
    purpose: 'INVITATION' | 'PASSWORD_RESET',
    client: AdminClient,
  ): Promise<void> {
    await this.claim(LIMITS.linkAddress, addressKey(client), client, 'link');
    const { id: linkId, admin } = await this.links.find(token, purpose);
    assertStrongPassword(password, admin);
    const passwordHash = await createPasswordHash(password);
    const accepted = purpose === 'INVITATION';
    await this.prisma.$transaction(async (tx) => {
      await lockAdminRows(tx, [admin.id]);
      await this.links.spend(tx, linkId, admin.id, purpose);
      await tx.adminUser.update({
        where: { id: admin.id },
        data: {
          passwordHash,
          passwordChangedAt: new Date(),
          ...(accepted ? { status: AdminStatus.ACTIVE } : {}),
        },
      });
      await this.links.voidAll(tx, admin.id);
      await this.sessions.endAll(tx, admin.id, 'password changed');
      // Whoever used up the attempts with the old password has no claim on the new one.
      await this.limits.clear(tx, LIMITS.loginAccount, admin.email);
      await this.limits.clear(tx, LIMITS.codeAccount, admin.id);
      await this.audit.record(
        tx,
        { actor: admin, client },
        {
          action: accepted ? 'auth.invitation_accepted' : 'auth.password_reset',
          resource: 'admin',
          resourceId: admin.id,
          description: accepted
            ? 'Accepted the invitation and chose a password'
            : 'Reset the password with an emailed link',
        },
      );
    });
  }

  /**
   * Everything about the account happens after the answer, so neither the words nor the time say whether there is one.
   * An earlier link stays good until it expires: otherwise anybody who knows the email could keep breaking the real one.
   */
  async forgotPassword(email: string, client: AdminClient): Promise<void> {
    await this.claim(
      LIMITS.forgotAddress,
      addressKey(client),
      client,
      'password reset',
    );
    await this.claim(LIMITS.forgotAccount, email, client, 'password reset');
    void this.sendResetLink(email, client).catch((error: unknown) =>
      this.logger.error(
        `A password reset was not sent: ${error instanceof Error ? error.name : 'unknown error'}`,
      ),
    );
  }

  private async sendResetLink(
    email: string,
    client: AdminClient,
  ): Promise<void> {
    const admin = await this.prisma.adminUser.findUnique({ where: { email } });
    // Somebody who has not accepted an invitation has no password to reset: that is a new invitation.
    if (
      !admin ||
      admin.status !== AdminStatus.ACTIVE ||
      admin.passwordHash === null
    ) {
      await this.audit.recordRefusal(
        { actor: admin, client },
        {
          action: 'auth.password_reset_requested',
          resource: 'admin',
          resourceId: admin?.id,
          description: 'Password reset asked for an email no active admin uses',
          result: 'failure',
        },
      );
      return;
    }
    const token = await this.prisma.$transaction(async (tx) => {
      await this.audit.record(
        tx,
        { actor: admin, client },
        {
          action: 'auth.password_reset_requested',
          resource: 'admin',
          resourceId: admin.id,
          description: 'Password reset link asked for',
        },
      );
      return this.links.create(tx, admin.id, 'PASSWORD_RESET', {
        replace: false,
      });
    });
    await this.links.send(admin, 'PASSWORD_RESET', token);
  }

  /** Ends every session, this one included: whoever else knew the old password is out, and the admin signs in again. */
  async changePassword(
    context: SignedInContext,
    {
      currentPassword,
      newPassword,
    }: { currentPassword: string; newPassword: string },
  ): Promise<void> {
    const { actor, client } = context;
    await this.claim(
      LIMITS.currentPassword,
      actor.id,
      client,
      'password change',
    );
    const admin = await this.prisma.adminUser.findUniqueOrThrow({
      where: { id: actor.id },
    });
    if (
      admin.passwordHash === null ||
      !(await verifySecret(currentPassword, admin.passwordHash))
    ) {
      await this.audit.recordRefusal(context, {
        action: 'auth.password_changed',
        resource: 'admin',
        resourceId: actor.id,
        description: 'Password not changed: the current one was wrong',
        result: 'failure',
      });
      throw invalidLogin();
    }
    assertStrongPassword(newPassword, admin);
    if (newPassword === currentPassword) {
      throw conflict('Choose a password you are not using now.');
    }
    const passwordHash = await createPasswordHash(newPassword);
    await this.prisma.$transaction(async (tx) => {
      await this.lockOwnAccount(tx, actor);
      const { count } = await tx.adminUser.updateMany({
        where: { id: actor.id, passwordHash: admin.passwordHash },
        data: { passwordHash, passwordChangedAt: new Date() },
      });
      if (count !== 1) throw sessionEnded();
      await this.links.voidAll(tx, actor.id);
      await this.sessions.endAll(tx, actor.id, 'password changed');
      await this.audit.record(tx, context, {
        action: 'auth.password_changed',
        resource: 'admin',
        resourceId: actor.id,
        description: 'Changed the password',
      });
    });
    await this.limits.clear(this.prisma, LIMITS.currentPassword, actor.id);
  }

  newRecoveryCodes(context: SignedInContext): Promise<string[]> {
    const { actor } = context;
    return this.prisma.$transaction(async (tx) => {
      await this.lockOwnAccount(tx, actor);
      const codes = await this.replaceRecoveryCodes(tx, actor.id);
      await this.audit.record(tx, context, {
        action: 'auth.recovery_codes_replaced',
        resource: 'admin',
        resourceId: actor.id,
        description: 'Made new recovery codes; the old ones stopped working',
      });
      return codes;
    });
  }

  /** The account and this session as they stand now, held until the transaction ends. */
  private async lockOwnAccount(
    tx: Prisma.TransactionClient,
    actor: AdminActor,
  ): Promise<void> {
    await lockAdminRows(tx, [actor.id]);
    const session = await tx.adminSession.findUnique({
      where: { id: actor.sessionId },
      select: { revokedAt: true, admin: { select: { status: true } } },
    });
    if (
      session?.revokedAt !== null ||
      session.admin.status !== AdminStatus.ACTIVE
    ) {
      throw sessionEnded();
    }
  }

  private async claim(
    limit: AttemptLimit,
    subject: string,
    client: AdminClient,
    what: string,
  ): Promise<void> {
    const wait = await this.limits.count(limit, subject);
    if (wait === null) return;
    await this.refusedByLimit(limit, client, what);
    throw new AdminLockedException(wait);
  }

  private refusedByLimit(
    limit: AttemptLimit,
    client: AdminClient,
    what: string,
  ): Promise<void> {
    const context: AuditContext = { actor: null, client };
    return this.audit.recordRefusal(context, {
      action: 'auth.locked',
      resource: 'session',
      description: `Refused: too many attempts (${what})`,
      result: 'denied',
      changes: [{ field: 'limit', before: null, after: limit.name }],
    });
  }

  /** Whether this admin finished signing in from this address, password and code, in the last 90 days. */
  private async isKnownAddress(
    adminId: string | undefined,
    client: AdminClient,
  ): Promise<boolean> {
    if (!adminId || client.ipAddress === null) return false;
    const seen = await this.prisma.adminSession.findMany({
      where: {
        adminId,
        ipAddress: { not: null },
        createdAt: { gt: new Date(Date.now() - KNOWN_ADDRESS_MS) },
      },
      orderBy: { createdAt: 'desc' },
      select: { ipAddress: true },
      take: KNOWN_ADDRESSES_READ,
    });
    const address = addressKey(client);
    return seen.some(
      ({ ipAddress }) =>
        ipAddress !== null && normalizeIp(ipAddress) === address,
    );
  }
}

/** An IPv6 caller owns a /64, so that is what is counted. An address we were not told is one shared bucket. */
const addressKey = ({ ipAddress }: AdminClient): string =>
  ipAddress === null ? 'unknown' : normalizeIp(ipAddress);

function meOf(
  admin: Pick<
    AdminActor,
    | 'id'
    | 'name'
    | 'email'
    | 'role'
    | 'permissions'
    | 'lastLoginAt'
    | 'steppedUpAt'
  >,
): Me {
  const until =
    admin.steppedUpAt && new Date(admin.steppedUpAt.getTime() + STEP_UP_MS);
  return {
    id: admin.id,
    name: admin.name,
    email: admin.email,
    role: { id: admin.role.id, name: admin.role.name },
    permissions: [...admin.permissions],
    stepUpUntil: until && until > new Date() ? until.toISOString() : null,
    lastLoginAt: admin.lastLoginAt?.toISOString() ?? null,
  };
}
