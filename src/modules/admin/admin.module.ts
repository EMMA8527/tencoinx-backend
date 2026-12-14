import { Module } from '@nestjs/common';
import { adminApiConfig } from '../../config/env.config';
import { MailService } from '../../services/mail/mail.service';
import { ADMIN_ALLOWLIST, AddressAllowlist } from './access/address-allowlist';
import { AdminGuard } from './access/admin.guard';
import { AdminRoutes } from './access/admin-routes.service';
import { AdminAuditController } from './audit/admin-audit.controller';
import { AdminAuditReader } from './audit/admin-audit.reader';
import { AdminAudit } from './audit/admin-audit.service';
import { AdminAuthController } from './auth/admin-auth.controller';
import { AdminAuthService } from './auth/admin-auth.service';
import { AdminLimits } from './auth/admin-limits.service';
import { AdminLinks } from './auth/admin-links.service';
import { AdminSessions } from './auth/admin-sessions.service';
import { AdminCustomersController } from './customers/admin-customers.controller';
import { AdminCustomersService } from './customers/admin-customers.service';
import {
  AdminPermissionsController,
  AdminRolesController,
} from './roles/admin-roles.controller';
import { AdminRolesService } from './roles/admin-roles.service';
import { AdminStaffController } from './staff/admin-staff.controller';
import { AdminStaffService } from './staff/admin-staff.service';
import { AdminTransactionsController } from './transactions/admin-transactions.controller';
import { AdminTransactionsService } from './transactions/admin-transactions.service';

/**
 * The API of the admin (D-003, D-034; docs-admin-design.md): everything under /api/admin. It shares the database with the
 * customers' API and nothing of its sign-in: its own accounts, sessions and guard.
 */
@Module({
  controllers: [
    AdminAuthController,
    AdminStaffController,
    AdminRolesController,
    AdminPermissionsController,
    AdminAuditController,
    AdminCustomersController,
    AdminTransactionsController,
  ],
  providers: [
    {
      provide: ADMIN_ALLOWLIST,
      useFactory: () => new AddressAllowlist(adminApiConfig().allowedAddresses),
    },
    MailService,
    AdminGuard,
    AdminRoutes,
    AdminAudit,
    AdminAuditReader,
    AdminSessions,
    AdminLimits,
    AdminLinks,
    AdminAuthService,
    AdminRolesService,
    AdminStaffService,
    AdminCustomersService,
    AdminTransactionsService,
  ],
})
export class AdminModule {}
