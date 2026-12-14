#!/usr/bin/env node
/**
 * Invites the first Super Admin of the admin (D-034). There is no default admin and no default password: this prints a link
 * that works once, for 3 days, and the person chooses the password and sets up the authenticator themselves.
 *
 *   npm run build
 *   DATABASE_URL=postgresql://... ADMIN_APP_URL=https://admin.example.com \
 *     node scripts/create-admin.js --email ada@example.com --name "Ada Obi"
 *
 * - Run again for the same email while the invitation is open: a new link, and the old one stops working.
 * - Refuses when a Super Admin can already sign in: that person invites others from the admin. --force is for when nobody
 *   can any more (the only Super Admin lost the phone and the recovery codes): invite another email, and the new Super
 *   Admin resets the first one's authenticator.
 *
 * Whoever sees the link before it is used can become Super Admin: run this where the output is not recorded.
 */
'use strict';

const path = require('node:path');
const { parseArgs } = require('node:util');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('@prisma/client');

const dist = (file) => require(path.resolve(__dirname, '../dist', file));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CLIENT = { ipAddress: null, userAgent: 'scripts/create-admin.js', requestId: null };

class Refused extends Error {}

async function main() {
  const { values } = parseArgs({
    options: { email: { type: 'string' }, name: { type: 'string' }, force: { type: 'boolean', default: false } },
  });
  const email = values.email?.trim().toLowerCase() ?? '';
  const name = values.name?.trim().replace(/\s+/g, ' ') ?? '';
  if (!EMAIL.test(email) || email.length > 254 || name.length < 2 || name.length > 100) {
    throw new Refused('Usage: node scripts/create-admin.js --email <email> --name "<full name>" [--force]');
  }
  if (!process.env.DATABASE_URL) throw new Refused('DATABASE_URL is not set');

  const { adminAppOrigin } = dist('config/env.config');
  const { AdminAudit } = dist('modules/admin/audit/admin-audit.service');
  const { AdminLinks } = dist('modules/admin/auth/admin-links.service');
  const { seedSystemRoles } = dist('modules/admin/roles/admin-roles.seed');
  const { SUPER_ADMIN } = dist('modules/admin/roles/system-roles');
  const { USABLE_SUPER_ADMIN } = dist('modules/admin/staff/admin-staff.service');
  const origin = adminAppOrigin();

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
  try {
    const token = await prisma.$transaction(async (tx) => {
      // Also takes the admin-access lock, so two runs at once cannot both find nobody.
      await seedSystemRoles(tx);
      if (!values.force && (await tx.adminUser.count({ where: USABLE_SUPER_ADMIN })) > 0) {
        throw new Refused('There is already a Super Admin who can sign in. Ask them for an invitation, or pass --force.');
      }
      const role = await tx.adminRole.findUniqueOrThrow({ where: { systemKey: SUPER_ADMIN } });
      const known = await tx.adminUser.findUnique({ where: { email } });
      if (known && (known.status !== 'INVITED' || known.roleId !== role.id)) {
        throw new Refused('This email is already on the staff list. Use another one.');
      }
      const admin = known ?? (await tx.adminUser.create({ data: { email, name, roleId: role.id } }));
      await new AdminAudit(prisma).record(tx, { actor: null, client: CLIENT }, {
        action: 'staff.invited',
        resource: 'admin',
        resourceId: admin.id,
        description: `Invited ${admin.name} as ${role.name} with scripts/create-admin.js${values.force ? ' --force' : ''}`,
        changes: [{ field: 'role', before: null, after: role.name }],
      });
      return new AdminLinks(prisma, null).create(tx, admin.id, 'INVITATION', { replace: true });
    });
    console.log('Invited. Open this once, within 3 days, to choose the password:');
    console.log(`  ${origin ?? '<the address of the admin>'}/accept-invitation?token=${token}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Refused ? error.message : `Failed: ${error.message}`);
  process.exit(1);
});
