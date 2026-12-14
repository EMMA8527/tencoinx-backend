import { Injectable, NotFoundException } from '@nestjs/common';
import {
  type AdminRole,
  AdminStatus,
  type AdminUser,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { SignedInContext } from '../access/admin-access';
import { EVERYTHING, holdsAll, type Permission } from '../access/permissions';
import { AdminAudit } from '../audit/admin-audit.service';
import { LIMITS } from '../auth/admin-auth.constants';
import { AdminLimits } from '../auth/admin-limits.service';
import { AdminLinks } from '../auth/admin-links.service';
import { AdminSessions } from '../auth/admin-sessions.service';
import { conflict, forbidden } from '../shared/admin-errors';
import {
  holdActor,
  lockAdminAccess,
  lockAdminRows,
} from '../shared/admin-locks';
import {
  afterCursor,
  type Cursor,
  cursorTime,
  decodeCursor,
  inOrderOf,
  pageOf,
} from '../shared/cursor';
import { allOf, anywhere } from '../shared/list.dto';
import type { AdminStaffQueryDto, InviteStaffDto } from './admin-staff.dto';

const WITH_ROLE = {
  role: true,
  invitedBy: { select: { name: true } },
} satisfies Prisma.AdminUserInclude;
type Staff = AdminUser & {
  role: AdminRole;
  invitedBy: { name: string } | null;
};

const STAFF_TIME = Prisma.sql`a.created_at`;

/**
 * Who works here (docs-admin-design.md, section 2, rules 3 and 6). Every write takes the `admin-access` lock first, reads
 * the admin and the person again, then judges: nobody manages themselves, nobody manages or grants what they do not hold,
 * and one Super Admin who can sign in is always left.
 */
@Injectable()
export class AdminStaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: AdminSessions,
    private readonly links: AdminLinks,
    private readonly limits: AdminLimits,
    private readonly audit: AdminAudit,
  ) {}

  /** A handful of rows, so no index for the search. */
  async list(query: AdminStaffQueryDto) {
    const { limit } = query;
    const text = query.search === undefined ? null : anywhere(query.search);
    const where = allOf([
      afterCursor(decodeCursor(query.cursor), STAFF_TIME, Prisma.sql`a.id`),
      ...(text
        ? [Prisma.sql`(a.name ILIKE ${text} OR a.email ILIKE ${text})`]
        : []),
      ...(query.status
        ? [Prisma.sql`a.status = ${query.status}::"AdminStatus"`]
        : []),
      ...(query.roleId ? [Prisma.sql`a.role_id = ${query.roleId}::uuid`] : []),
    ]);
    const found = await this.prisma.$queryRaw<Cursor[]>`
      SELECT a.id, ${cursorTime(STAFF_TIME)} AS at FROM admin_users a WHERE ${where}
      ORDER BY a.created_at DESC, a.id DESC LIMIT ${limit + 1}`;
    const { rows, nextCursor } = pageOf(found, limit);
    const staff = await this.prisma.adminUser.findMany({
      where: { id: { in: rows.map(({ id }) => id) } },
      include: WITH_ROLE,
    });
    return { data: inOrderOf(rows, staff).map(staffRow), nextCursor };
  }

  async get(id: string) {
    const staff = await this.prisma.adminUser.findUnique({
      where: { id },
      include: WITH_ROLE,
    });
    if (!staff) throw new NotFoundException('Staff member not found');
    return staffRow(staff);
  }

  async invite(context: SignedInContext, dto: InviteStaffDto) {
    await this.limits.claim(LIMITS.invitationsSent, context.actor.id);
    const { staff, token } = await this.prisma.$transaction(async (tx) => {
      const held = await this.begin(tx, context, 'team:invite');
      const role = await grantable(tx, dto.roleId, held);
      const known = await tx.adminUser.findUnique({
        where: { email: dto.email },
      });
      if (known)
        throw conflict(
          'Somebody with this email is already on the staff list.',
        );
      const staff = await tx.adminUser.create({
        data: {
          email: dto.email,
          name: dto.name,
          roleId: role.id,
          invitedById: context.actor.id,
        },
        include: WITH_ROLE,
      });
      const token = await this.links.create(tx, staff.id, 'INVITATION', {
        replace: true,
      });
      await this.audit.record(tx, context, {
        action: 'staff.invited',
        resource: 'admin',
        resourceId: staff.id,
        description: `Invited ${staff.name} as ${role.name}`,
        changes: [{ field: 'role', before: null, after: role.name }],
      });
      return { staff, token };
    });
    const emailSent = await this.links.send(staff, 'INVITATION', token);
    return { ...staffRow(staff), emailSent };
  }

  async resendInvitation(context: SignedInContext, id: string) {
    await this.limits.claim(LIMITS.invitationsSent, context.actor.id);
    const { staff, token } = await this.prisma.$transaction(async (tx) => {
      const held = await this.begin(tx, context, 'team:invite');
      const staff = await this.manageable(tx, context, id, held);
      if (staff.status !== AdminStatus.INVITED) {
        throw conflict('This person is not waiting for an invitation.');
      }
      const token = await this.links.create(tx, id, 'INVITATION', {
        replace: true,
      });
      await this.audit.record(tx, context, {
        action: 'staff.invitation_resent',
        resource: 'admin',
        resourceId: id,
        description: `Sent ${staff.name} a new invitation; the earlier one stopped working`,
      });
      return { staff, token };
    });
    const emailSent = await this.links.send(staff, 'INVITATION', token);
    return { ...staffRow(staff), emailSent };
  }

  changeRole(context: SignedInContext, id: string, roleId: string) {
    return this.prisma.$transaction(async (tx) => {
      const held = await this.begin(tx, context, 'team:manage');
      const staff = await this.manageable(tx, context, id, held);
      const role = await grantable(tx, roleId, held);
      if (role.id === staff.roleId) return staffRow(staff);
      await this.keepOneSuperAdmin(tx, staff, role.permissions);
      const updated = await tx.adminUser.update({
        where: { id },
        data: { roleId },
        include: WITH_ROLE,
      });
      await this.sessions.endAll(tx, id, 'role changed');
      await this.audit.record(tx, context, {
        action: 'staff.role_changed',
        resource: 'admin',
        resourceId: id,
        description: `Changed ${staff.name}'s role`,
        changes: [{ field: 'role', before: staff.role.name, after: role.name }],
      });
      return staffRow(updated);
    });
  }

  disable(context: SignedInContext, id: string, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      const held = await this.begin(tx, context, 'team:manage');
      const staff = await this.manageable(tx, context, id, held);
      if (staff.status === AdminStatus.DISABLED) return staffRow(staff);
      await this.keepOneSuperAdmin(tx, staff, []);
      const updated = await tx.adminUser.update({
        where: { id },
        data: {
          status: AdminStatus.DISABLED,
          disabledAt: new Date(),
          disabledReason: reason,
        },
        include: WITH_ROLE,
      });
      await this.sessions.endAll(tx, id, 'disabled');
      await this.links.voidAll(tx, id);
      await this.audit.record(tx, context, {
        action: 'staff.disabled',
        resource: 'admin',
        resourceId: id,
        description: `Disabled ${staff.name}`,
        reason,
        changes: [
          { field: 'status', before: staff.status, after: updated.status },
        ],
      });
      return staffRow(updated);
    });
  }

  /** Back to where they were: active with the same password and authenticator, or waiting for a new invitation. */
  enable(context: SignedInContext, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const held = await this.begin(tx, context, 'team:manage');
      const staff = await this.manageable(tx, context, id, held);
      if (staff.status !== AdminStatus.DISABLED) return staffRow(staff);
      const updated = await tx.adminUser.update({
        where: { id },
        data: {
          status:
            staff.passwordHash === null
              ? AdminStatus.INVITED
              : AdminStatus.ACTIVE,
          disabledAt: null,
          disabledReason: null,
        },
        include: WITH_ROLE,
      });
      await this.audit.record(tx, context, {
        action: 'staff.enabled',
        resource: 'admin',
        resourceId: id,
        description: `Enabled ${staff.name}`,
        changes: [
          { field: 'status', before: staff.status, after: updated.status },
        ],
      });
      return staffRow(updated);
    });
  }

  /** For a lost phone. The next sign-in sets up a new authenticator; the recovery codes go with the old one. */
  resetAuthenticator(context: SignedInContext, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const held = await this.begin(tx, context, 'team:manage');
      const staff = await this.manageable(tx, context, id, held);
      const updated = await tx.adminUser.update({
        where: { id },
        data: {
          totpSecretEnc: null,
          totpConfirmedAt: null,
          totpLastStep: null,
        },
        include: WITH_ROLE,
      });
      await tx.adminRecoveryCode.deleteMany({ where: { adminId: id } });
      await this.sessions.endAll(tx, id, 'authenticator reset');
      await this.audit.record(tx, context, {
        action: 'staff.authenticator_reset',
        resource: 'admin',
        resourceId: id,
        description: `Reset ${staff.name}'s authenticator`,
      });
      return staffRow(updated);
    });
  }

  /** The lock, then what this admin holds now. */
  private async begin(
    tx: Prisma.TransactionClient,
    { actor }: SignedInContext,
    permission: Permission,
  ): Promise<readonly string[]> {
    await lockAdminAccess(tx);
    return holdActor(tx, actor, permission);
  }

  /** The person, locked, if this admin may manage them. */
  private async manageable(
    tx: Prisma.TransactionClient,
    { actor }: SignedInContext,
    id: string,
    held: readonly string[],
  ): Promise<Staff> {
    if (id.toLowerCase() === actor.id)
      throw forbidden('You cannot do this to yourself.');
    await lockAdminRows(tx, [id]);
    const staff = await tx.adminUser.findUnique({
      where: { id },
      include: WITH_ROLE,
    });
    if (!staff) throw new NotFoundException('Staff member not found');
    if (!holdsAll(held, staff.role.permissions)) {
      throw forbidden('This person may do something you may not do yourself.');
    }
    return staff;
  }

  /**
   * Refuses to take the Super Admin role from the last person who can sign in with it. Nobody can manage themselves, so
   * whoever asks is normally such a person too; this holds even when that stops being so.
   */
  private async keepOneSuperAdmin(
    tx: Prisma.TransactionClient,
    staff: Staff,
    nextPermissions: readonly string[],
  ): Promise<void> {
    if (
      !staff.role.permissions.includes(EVERYTHING) ||
      nextPermissions.includes(EVERYTHING)
    ) {
      return;
    }
    const others = await tx.adminUser.count({
      where: { ...USABLE_SUPER_ADMIN, id: { not: staff.id } },
    });
    if (others === 0) throw conflict('This is the last active Super Admin.');
  }
}

export const USABLE_SUPER_ADMIN = {
  status: AdminStatus.ACTIVE,
  passwordHash: { not: null },
  role: { permissions: { has: EVERYTHING } },
} satisfies Prisma.AdminUserWhereInput;

async function grantable(
  tx: Prisma.TransactionClient,
  roleId: string,
  held: readonly string[],
): Promise<AdminRole> {
  const role = await tx.adminRole.findUnique({ where: { id: roleId } });
  if (!role) throw new NotFoundException('Role not found');
  if (!holdsAll(held, role.permissions)) {
    throw forbidden('This role allows something you may not do yourself.');
  }
  return role;
}

function staffRow(staff: Staff) {
  return {
    id: staff.id,
    name: staff.name,
    email: staff.email,
    status: staff.status,
    role: { id: staff.role.id, name: staff.role.name },
    invitedBy: staff.invitedBy?.name ?? null,
    lastLoginAt: staff.lastLoginAt?.toISOString() ?? null,
    createdAt: staff.createdAt.toISOString(),
  };
}
