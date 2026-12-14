import type { Prisma } from '@prisma/client';
import { lockAdminAccess } from '../shared/admin-locks';
import { SYSTEM_ROLES } from './system-roles';

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item, at) => item === b[at]);

/**
 * Makes the system roles as the code says they are. Safe to run any number of times, and from two servers at once: one
 * waits for the other and then finds nothing to do. A role somebody made under one of these names before is renamed, with
 * its permissions and people as they were: taking it over would hand them a system role's powers.
 */
export async function seedSystemRoles(
  tx: Prisma.TransactionClient,
): Promise<void> {
  await lockAdminAccess(tx);
  for (const { key, name, description, permissions } of SYSTEM_ROLES) {
    const wanted = { name, description, permissions: [...permissions] };
    const role = await tx.adminRole.findUnique({ where: { systemKey: key } });
    if (
      role &&
      role.name === name &&
      role.description === description &&
      sameList(role.permissions, permissions)
    ) {
      continue;
    }
    const taken = await tx.adminRole.findFirst({
      where: { name, OR: [{ systemKey: null }, { systemKey: { not: key } }] },
    });
    if (taken) {
      await tx.adminRole.update({
        where: { id: taken.id },
        data: { name: `${name} (earlier ${taken.id.slice(-12)})` },
      });
    }
    await tx.adminRole.upsert({
      where: { systemKey: key },
      create: { systemKey: key, ...wanted },
      update: wanted,
    });
  }
}
