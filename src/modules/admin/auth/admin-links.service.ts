import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  type AdminLinkPurpose,
  AdminStatus,
  type Prisma,
} from '@prisma/client';
import { adminAppOrigin } from '../../../config/env.config';
import { PrismaService } from '../../../prisma/prisma.service';
import { MailService } from '../../../services/mail/mail.service';
import {
  createSessionToken,
  hashSessionToken,
} from '../../../utils/crypto.util';
import { INVITATION_MS, PASSWORD_RESET_MS } from './admin-auth.constants';

const LINKS = {
  INVITATION: {
    kind: 'invitation',
    page: 'accept-invitation',
    lastsMs: INVITATION_MS,
    lasts: '3 days',
    wants: AdminStatus.INVITED,
  },
  PASSWORD_RESET: {
    kind: 'password reset',
    page: 'reset-password',
    lastsMs: PASSWORD_RESET_MS,
    lasts: '30 minutes',
    wants: AdminStatus.ACTIVE,
  },
} as const satisfies Record<AdminLinkPurpose, unknown>;

/** One answer for a link that is unknown, used, replaced or too old. */
const linkEnded = () =>
  new NotFoundException('This link is not valid any more. Ask for a new one.');

/** Invitation and password-reset links: 256 random bits, stored hashed, used once. */
@Injectable()
export class AdminLinks {
  private readonly logger = new Logger(AdminLinks.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {}

  /** The secret of a new link. `replace`: the earlier ones stop working. */
  async create(
    tx: Prisma.TransactionClient,
    adminId: string,
    purpose: AdminLinkPurpose,
    { replace }: { replace: boolean },
  ): Promise<string> {
    if (replace) await this.voidAll(tx, adminId, purpose);
    const token = createSessionToken();
    await tx.adminLinkToken.create({
      data: {
        adminId,
        purpose,
        tokenHash: hashSessionToken(token),
        expiresAt: new Date(Date.now() + LINKS[purpose].lastsMs),
      },
    });
    return token;
  }

  async voidAll(
    tx: Prisma.TransactionClient,
    adminId: string,
    purpose?: AdminLinkPurpose,
  ): Promise<void> {
    await tx.adminLinkToken.updateMany({
      where: { adminId, purpose, usedAt: null },
      data: { usedAt: new Date() },
    });
  }

  /** After the commit. Whether the email went out: the admin who invited must know, and can send it again. */
  async send(
    to: { email: string; name: string },
    purpose: AdminLinkPurpose,
    token: string,
  ): Promise<boolean> {
    const { kind, page, lasts } = LINKS[purpose];
    try {
      const origin = adminAppOrigin();
      if (origin === null) {
        this.logger.error(
          `ADMIN_APP_URL is not set: no ${kind} email was sent`,
        );
        return false;
      }
      return await this.mail.sendAdminLink(to.email, to.name, {
        kind,
        url: `${origin}/${page}?token=${token}`,
        expiresIn: lasts,
      });
    } catch {
      // MailService has logged why, masked.
      this.logger.error(`The ${kind} email could not be sent`);
      return false;
    }
  }

  /** Who an open link is for, or a 404. Changes nothing. */
  async find(token: string, purpose: AdminLinkPurpose) {
    const link = await this.prisma.adminLinkToken.findUnique({
      where: { tokenHash: hashSessionToken(token) },
      include: { admin: { include: { role: true } } },
    });
    if (
      !link ||
      link.purpose !== purpose ||
      link.usedAt !== null ||
      link.expiresAt <= new Date() ||
      link.admin.status !== LINKS[purpose].wants
    ) {
      throw linkEnded();
    }
    return link;
  }

  /** Uses the link, once however many requests carry it, or a 404. Call with the admin's row locked. */
  async spend(
    tx: Prisma.TransactionClient,
    linkId: string,
    adminId: string,
    purpose: AdminLinkPurpose,
  ): Promise<void> {
    const { count } = await tx.adminLinkToken.updateMany({
      where: {
        id: linkId,
        adminId,
        purpose,
        usedAt: null,
        expiresAt: { gt: new Date() },
        admin: { status: LINKS[purpose].wants },
      },
      data: { usedAt: new Date() },
    });
    if (count !== 1) throw linkEnded();
  }
}
