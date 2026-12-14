import { BadRequestException } from '@nestjs/common';
import { AdminStatus, Prisma } from '@prisma/client';
import { EVERYTHING, holds, type Permission } from '../access/permissions';
import type { SignedInContext } from '../access/admin-access';
import { conflict } from './admin-errors';
import { holdActor, holdAdmins } from './admin-locks';

export type Person = { readonly id: string; readonly name: string };
/** Whose work it is: mine, nobody's, or one admin's. */
export type AssigneeFilter = 'me' | 'none' | (string & {});

/** Active admins whose role holds every one of `needs`, by name. There are few admins. */
export async function assignable(
  db: Pick<Prisma.TransactionClient, 'adminUser'>,
  needs: readonly Permission[],
): Promise<Person[]> {
  return db.adminUser.findMany({
    where: {
      status: AdminStatus.ACTIVE,
      role: {
        OR: [
          { permissions: { has: EVERYTHING } },
          { permissions: { hasEvery: [...needs] } },
        ],
      },
    },
    select: { id: true, name: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
}

/**
 * Steps 1 to 3 of the admin's lock order for giving work to somebody: who gives and who gets it are held as they are until the
 * transaction ends. Returns what the giver may do, and a check to make once it is known what the work needs.
 */
export async function holdForAssigning(
  tx: Prisma.TransactionClient,
  context: SignedInContext,
  adminId: string | null,
  permission: Permission,
): Promise<{
  permissions: readonly string[];
  assertMayWork: (...needs: Permission[]) => void;
}> {
  const admins = await holdAdmins(
    tx,
    [context.actor.id, adminId].filter((id) => id !== null),
  );
  const permissions = await holdActor(tx, context.actor, permission);
  return {
    permissions,
    assertMayWork: (...needs) => {
      if (adminId === null) return;
      const admin = admins.get(adminId);
      if (
        admin?.status !== AdminStatus.ACTIVE ||
        !needs.every((need) => holds(admin.permissions, need))
      ) {
        throw new BadRequestException([
          'adminId must be an active admin whose role allows this work',
        ]);
      }
    },
  };
}

/** Two people taking the same thing at once: the second is told, when the page said what it saw. */
export function assertStillWith(
  current: string | null,
  seen: string | null | undefined,
): void {
  if (seen !== undefined && seen !== current) {
    throw conflict('Somebody else was given this meanwhile. Load it again.');
  }
}

/** The filter as a condition on a column. */
export function assignedTo(
  column: Prisma.Sql,
  assignee: AssigneeFilter | undefined,
  me: string,
): Prisma.Sql[] {
  switch (assignee) {
    case undefined:
      return [];
    case 'none':
      return [Prisma.sql`${column} IS NULL`];
    case 'me':
      return [Prisma.sql`${column} = ${me}::uuid`];
    default:
      return [Prisma.sql`${column} = ${assignee}::uuid`];
  }
}
