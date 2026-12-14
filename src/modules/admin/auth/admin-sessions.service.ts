import { Injectable } from '@nestjs/common';
import { AdminStatus, type Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  createSessionToken,
  hashSessionToken,
} from '../../../utils/crypto.util';
import type { AdminClient } from '../../../common/admin/admin-client';
import type { AdminActor } from '../access/admin-access';
import {
  SESSION_IDLE_MS,
  SESSION_MAX_MS,
  SESSION_TOUCH_MS,
} from './admin-auth.constants';

const BEARER = /^Bearer ([A-Za-z0-9_-]{20,100})$/;

/** Opening, reading and ending admin sessions (docs-admin-design.md, section 2, rules 1 and 3). */
@Injectable()
export class AdminSessions {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The admin whose session `authorization` carries, or null: no token, unknown, ended, 30 minutes idle, 12 hours old, or
   * an admin who is not active. One read by a unique index.
   */
  async read(authorization: string | undefined): Promise<AdminActor | null> {
    const token = BEARER.exec(authorization ?? '')?.[1];
    if (!token) return null;
    const session = await this.prisma.adminSession.findUnique({
      where: { tokenHash: hashSessionToken(token) },
      include: { admin: { include: { role: true } } },
    });
    if (!session || session.revokedAt !== null) return null;

    const now = new Date();
    const idleMs = now.getTime() - session.lastActiveAt.getTime();
    if (session.expiresAt <= now || idleMs >= SESSION_IDLE_MS) return null;
    const { admin } = session;
    if (
      admin.status !== AdminStatus.ACTIVE ||
      admin.passwordHash === null ||
      admin.totpSecretEnc === null
    ) {
      return null;
    }
    if (idleMs >= SESSION_TOUCH_MS) {
      await this.prisma.adminSession.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { lastActiveAt: now },
      });
    }
    return {
      id: admin.id,
      name: admin.name,
      email: admin.email,
      role: { id: admin.role.id, name: admin.role.name },
      permissions: admin.role.permissions,
      lastLoginAt: admin.lastLoginAt,
      sessionId: session.id,
      steppedUpAt: session.steppedUpAt,
    };
  }

  /** Call with the admin's row locked, so it cannot be disabled in between. The token is returned once and not kept. */
  async open(
    tx: Prisma.TransactionClient,
    adminId: string,
    client: AdminClient,
    now: Date,
    steppedUp: boolean,
  ): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
    const token = createSessionToken();
    const expiresAt = new Date(now.getTime() + SESSION_MAX_MS);
    const { id } = await tx.adminSession.create({
      data: {
        adminId,
        tokenHash: hashSessionToken(token),
        ipAddress: client.ipAddress,
        userAgent: client.userAgent,
        createdAt: now,
        lastActiveAt: now,
        expiresAt,
        steppedUpAt: steppedUp ? now : null,
      },
      select: { id: true },
    });
    return { token, sessionId: id, expiresAt };
  }

  /**
   * Ends every session and every half-finished sign-in of an admin, for good: nothing sets revoked_at back, so enabling the
   * admin later brings none of them back. Call with the admin's row locked, in the transaction of the change.
   */
  async endAll(
    tx: Prisma.TransactionClient,
    adminId: string,
    reason: string,
  ): Promise<void> {
    const now = new Date();
    await tx.adminSession.updateMany({
      where: { adminId, revokedAt: null },
      data: { revokedAt: now, revokedReason: reason },
    });
    await tx.adminLoginChallenge.updateMany({
      where: { adminId, usedAt: null },
      data: { usedAt: now, setupSecretEnc: null },
    });
  }
}
