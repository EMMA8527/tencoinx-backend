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
import { DojahModule } from '../../services/dojah/dojah.module';
import { FlutterWaveModule } from '../../services/flutterwave/flutterwave.module';
import { AdminComplianceController } from './compliance/admin-compliance.controller';
import { AdminComplianceService } from './compliance/admin-compliance.service';
import { CaseLinks } from './compliance/case-links';
import { CloseCase } from './compliance/close-case';
import { AdminCustomersController } from './customers/admin-customers.controller';
import { AdminCustomersService } from './customers/admin-customers.service';
import { AdminDashboardController } from './dashboard/admin-dashboard.controller';
import { AdminDashboardService } from './dashboard/admin-dashboard.service';
import { AdminKycController } from './kyc/admin-kyc.controller';
import { AdminKycService } from './kyc/admin-kyc.service';
import { ApproveKyc } from './kyc/kyc-proposal';
import { AdminProposalsController } from './proposals/admin-proposals.controller';
import { AdminProposals } from './proposals/admin-proposals.service';
import { ProposalHandlers } from './proposals/proposal-handlers.service';
import { AdminReviewsController } from './reviews/admin-reviews.controller';
import { AdminReviewsService } from './reviews/admin-reviews.service';
import {
  CloseReview,
  CreditDeposit,
  ReturnWithdrawal,
} from './reviews/review-proposals';
import { RecoverPayment } from './reviews/recover-payment';
import {
  AdminPermissionsController,
  AdminRolesController,
} from './roles/admin-roles.controller';
import { AdminRolesService } from './roles/admin-roles.service';
import { AdminStaffController } from './staff/admin-staff.controller';
import { AdminStaffService } from './staff/admin-staff.service';
import { AdminSupportController } from './support/admin-support.controller';
import { AdminSupportService } from './support/admin-support.service';
import { AdminTransactionsController } from './transactions/admin-transactions.controller';
import { AdminTransactionsService } from './transactions/admin-transactions.service';
import { AdminWalletsController } from './wallets/admin-wallets.controller';
import { AdminWalletsService } from './wallets/admin-wallets.service';

/**
 * The API of the admin (D-003, D-034; docs-admin-design.md): everything under /api/admin. It shares the database with the
 * customers' API and nothing of its sign-in: its own accounts, sessions and guard.
 */
@Module({
  imports: [DojahModule, FlutterWaveModule],
  controllers: [
    AdminAuthController,
    AdminStaffController,
    AdminRolesController,
    AdminPermissionsController,
    AdminAuditController,
    AdminCustomersController,
    AdminTransactionsController,
    AdminProposalsController,
    AdminReviewsController,
    AdminKycController,
    AdminWalletsController,
    AdminSupportController,
    AdminComplianceController,
    AdminDashboardController,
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
    CreditDeposit,
    ReturnWithdrawal,
    RecoverPayment,
    CloseReview,
    ApproveKyc,
    CloseCase,
    ProposalHandlers,
    AdminProposals,
    AdminReviewsService,
    AdminKycService,
    AdminWalletsService,
    AdminSupportService,
    CaseLinks,
    AdminComplianceService,
    AdminDashboardService,
  ],
})
export class AdminModule {}
