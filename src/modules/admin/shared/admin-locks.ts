import type { Prisma } from '@prisma/client';
import { AdminStatus } from '@prisma/client';
import type { AdminActor } from '../access/admin-access';
import { holds, type Permission } from '../access/permissions';
import { forbidden, sessionEnded } from './admin-errors';

/**
 * Lock order of the admin's own tables, before anything in utils/row-locks.util.ts:
 *  1. the `admin-access` advisory lock (who works here and what they may do: staff and roles);
 *  2. `admin_users` rows in ascending id, in one statement;
 *  3. `admin_roles` rows;
 *  4. `admin_sessions` rows;
 *  5. the `admin-proposal:<record>` advisory lock, then the `admin_proposals` row (proposals/admin-proposals.service.ts).
 * No customer path takes any of them.
 */

/** Step 1: one change to staff or roles at a time, so the rules below are judged on what is true when they are applied. */
export async function lockAdminAccess(
  tx: Prisma.TransactionClient,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('admin-access', 0))`;
}

/** Step 2, to change them. */
export async function lockAdminRows(
  tx: Prisma.TransactionClient,
  ids: readonly string[],
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM admin_users WHERE id = ANY(${[...ids]}::uuid[])
    ORDER BY id FOR NO KEY UPDATE`;
}

/**
 * The guard let the request in a moment ago. This says it again inside the transaction, and holds it: whoever is taking the
 * admin's role or session away either did so before, and nothing is written, or waits until this is done. Returns what the
 * admin may do now.
 */
export async function holdActor(
  tx: Prisma.TransactionClient,
  actor: Pick<AdminActor, 'id' | 'sessionId'>,
  permission: Permission,
): Promise<readonly string[]> {
  const [admin] = await tx.$queryRaw<
    { status: AdminStatus; role_id: string }[]
  >`
    SELECT status, role_id FROM admin_users WHERE id = ${actor.id}::uuid FOR SHARE`;
  if (admin?.status !== AdminStatus.ACTIVE) throw sessionEnded();
  const [role] = await tx.$queryRaw<{ permissions: string[] }[]>`
    SELECT permissions FROM admin_roles WHERE id = ${admin.role_id}::uuid FOR SHARE`;
  const [session] = await tx.$queryRaw<{ revoked_at: Date | null }[]>`
    SELECT revoked_at FROM admin_sessions WHERE id = ${actor.sessionId}::uuid FOR SHARE`;
  if (!session || session.revoked_at !== null) throw sessionEnded();
  if (!role || !holds(role.permissions, permission)) throw forbidden();
  return role.permissions;
}

/**
 * Steps 2 and 3 for several admins at once, before holdActor on one of them: their rows, then their roles, each set in
 * ascending id, held as they are until the transaction ends. An id without a row is left out.
 */
export async function holdAdmins(
  tx: Prisma.TransactionClient,
  ids: readonly string[],
): Promise<
  ReadonlyMap<
    string,
    { status: AdminStatus; roleId: string; permissions: readonly string[] }
  >
> {
  const admins = await tx.$queryRaw<
    { id: string; status: AdminStatus; role_id: string }[]
  >`
    SELECT id, status, role_id FROM admin_users WHERE id = ANY(${[...ids]}::uuid[])
    ORDER BY id FOR SHARE`;
  const roles = await tx.$queryRaw<{ id: string; permissions: string[] }[]>`
    SELECT id, permissions FROM admin_roles WHERE id = ANY(${admins.map((admin) => admin.role_id)}::uuid[])
    ORDER BY id FOR SHARE`;
  const permissionsOf = new Map(
    roles.map((role) => [role.id, role.permissions]),
  );
  return new Map(
    admins.map(({ id, status, role_id: roleId }) => [
      id,
      { status, roleId, permissions: permissionsOf.get(roleId) ?? [] },
    ]),
  );
}
