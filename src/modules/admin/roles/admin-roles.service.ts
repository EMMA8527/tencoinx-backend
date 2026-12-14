import {
  Injectable,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import type { AdminRole, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { equalsIgnoreCase } from '../../../utils/query.util';
import type { SignedInContext } from '../access/admin-access';
import { holdsAll, PERMISSION_KEYS, PERMISSIONS } from '../access/permissions';
import { AdminAudit, type AuditChange } from '../audit/admin-audit.service';
import { AdminSessions } from '../auth/admin-sessions.service';
import { conflict, forbidden } from '../shared/admin-errors';
import {
  holdActor,
  lockAdminAccess,
  lockAdminRows,
} from '../shared/admin-locks';
import type { CreateRoleDto, UpdateRoleDto } from './admin-roles.dto';
import { seedSystemRoles } from './admin-roles.seed';

const ROLE_CHANGED = 'This role changed since you opened it. Load it again.';

/**
 * Roles (docs-admin-design.md, section 2, rule 6). Every write takes the `admin-access` lock first, then reads what the
 * admin holds at that moment: two people changing each other's roles at once are judged one after the other.
 */
@Injectable()
export class AdminRolesService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: AdminSessions,
    private readonly audit: AdminAudit,
  ) {}

  onModuleInit(): Promise<void> {
    return this.prisma.$transaction((tx) => seedSystemRoles(tx));
  }

  permissions() {
    return PERMISSION_KEYS.map((key) => {
      const [group, label, description] = PERMISSIONS[key];
      return { key, label, group, description };
    });
  }

  async list() {
    const roles = await this.prisma.adminRole.findMany({
      include: { _count: { select: { admins: true } } },
      // The server's own first, then by name.
      orderBy: [{ systemKey: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }],
    });
    return roles.map(({ _count, ...role }) => roleRow(role, _count.admins));
  }

  create(context: SignedInContext, dto: CreateRoleDto) {
    return this.prisma.$transaction(async (tx) => {
      await lockAdminAccess(tx);
      const held = await holdActor(tx, context.actor, 'team:manage');
      if (!holdsAll(held, dto.permissions)) throw tooMuch();
      await assertNameFree(tx, dto.name, null);
      const role = await tx.adminRole.create({
        data: {
          name: dto.name,
          description: dto.description,
          permissions: sorted(dto.permissions),
        },
      });
      await this.audit.record(tx, context, {
        action: 'role.created',
        resource: 'role',
        resourceId: role.id,
        description: `Created the role ${role.name}`,
        changes: [
          { field: 'permissions', before: null, after: role.permissions },
        ],
      });
      return roleRow(role, 0);
    });
  }

  /** Takes effect at once; everyone with the role signs in again when its permissions change. */
  update(context: SignedInContext, id: string, dto: UpdateRoleDto) {
    return this.prisma.$transaction(async (tx) => {
      await lockAdminAccess(tx);
      const held = await holdActor(tx, context.actor, 'team:manage');
      const role = await this.editable(tx, context, id, held);
      if (versionOf(role) !== new Date(dto.updatedAt).getTime()) {
        throw conflict(ROLE_CHANGED);
      }
      const next = {
        name: dto.name ?? role.name,
        description: dto.description ?? role.description ?? '',
        permissions: dto.permissions
          ? sorted(dto.permissions)
          : role.permissions,
      };
      if (!holdsAll(held, next.permissions)) throw tooMuch();
      if (next.name !== role.name) await assertNameFree(tx, next.name, id);

      const permissionsChanged =
        next.permissions.join() !== sorted(role.permissions).join();
      const changes: AuditChange[] = [
        ...(next.name !== role.name
          ? [{ field: 'name', before: role.name, after: next.name }]
          : []),
        ...(next.description !== (role.description ?? '')
          ? [
              {
                field: 'description',
                before: role.description,
                after: next.description,
              },
            ]
          : []),
        ...(permissionsChanged
          ? [
              {
                field: 'permissions',
                before: role.permissions,
                after: next.permissions,
              },
            ]
          : []),
      ];
      const members = await tx.adminUser.findMany({
        where: { roleId: id },
        select: { id: true },
      });
      if (changes.length === 0) return roleRow(role, members.length);

      // The people before the role, the order holdActor takes them in (admin-locks.ts).
      if (permissionsChanged) {
        await lockAdminRows(
          tx,
          members.map((member) => member.id),
        );
      }
      const updated = await tx.adminRole.update({ where: { id }, data: next });
      if (permissionsChanged) {
        for (const member of members) {
          await this.sessions.endAll(tx, member.id, 'role changed');
        }
      }
      await this.audit.record(tx, context, {
        action: 'role.updated',
        resource: 'role',
        resourceId: id,
        description: `Changed the role ${updated.name}`,
        changes,
      });
      return roleRow(updated, members.length);
    });
  }

  async remove(context: SignedInContext, id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockAdminAccess(tx);
      const held = await holdActor(tx, context.actor, 'team:manage');
      const role = await this.editable(tx, context, id, held);
      if ((await tx.adminUser.count({ where: { roleId: id } })) > 0) {
        throw conflict(
          'People still have this role. Give them another one first.',
        );
      }
      await tx.adminRole.delete({ where: { id } });
      await this.audit.record(tx, context, {
        action: 'role.deleted',
        resource: 'role',
        resourceId: id,
        description: `Deleted the role ${role.name}`,
        changes: [
          { field: 'permissions', before: role.permissions, after: null },
        ],
      });
    });
  }

  /** The role, if this admin may change it: not a system one, not their own, and nothing in it they do not hold. */
  private async editable(
    tx: Prisma.TransactionClient,
    { actor }: SignedInContext,
    id: string,
    held: readonly string[],
  ): Promise<AdminRole> {
    const role = await tx.adminRole.findUnique({ where: { id } });
    if (!role) throw new NotFoundException('Role not found');
    if (role.systemKey !== null) throw forbidden('This role is fixed.');
    const own = await tx.adminUser.findUniqueOrThrow({
      where: { id: actor.id },
      select: { roleId: true },
    });
    if (own.roleId === id) throw forbidden('You cannot change your own role.');
    if (!holdsAll(held, role.permissions)) throw tooMuch();
    return role;
  }
}

const sorted = (permissions: readonly string[]) => [...permissions].sort();
const tooMuch = () =>
  forbidden('This role allows something you may not do yourself.');
const versionOf = (role: AdminRole) =>
  (role.updatedAt ?? role.createdAt).getTime();

async function assertNameFree(
  tx: Prisma.TransactionClient,
  name: string,
  except: string | null,
): Promise<void> {
  // "super admin" beside "Super Admin" would be read as the same role. The admin-access lock makes this check hold.
  const twin = await tx.adminRole.findFirst({
    where: {
      name: equalsIgnoreCase(name),
      ...(except ? { id: { not: except } } : {}),
    },
  });
  if (twin) throw conflict('There is already a role with this name.');
}

function roleRow(role: AdminRole, memberCount: number) {
  return {
    id: role.id,
    name: role.name,
    description: role.description ?? '',
    permissions: role.permissions,
    memberCount,
    system: role.systemKey !== null,
    updatedAt: (role.updatedAt ?? role.createdAt).toISOString(),
  };
}
