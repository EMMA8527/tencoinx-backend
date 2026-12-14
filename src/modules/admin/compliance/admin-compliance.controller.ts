import { Body, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { IdempotencyKey } from '../../../common/decorators/idempotency-key.decorator';
import {
  CurrentAdmin,
  RequirePermission,
  RequireStepUp,
  type SignedInContext,
  WithoutStepUp,
} from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import { IdPipe } from '../shared/id.pipe';
import { AssignDto, StaffNoteDto } from '../support/admin-support.dto';
import {
  AdminCasesQueryDto,
  CaseLinkDto,
  CloseCaseDto,
  OpenCaseDto,
  ReportCaseDto,
  UpdateCaseDto,
} from './admin-compliance.dto';
import { AdminComplianceService } from './admin-compliance.service';

/**
 * D-035. No route asks for compliance:reports here: a 403 would tell that the address means something. The service answers 404
 * for a case this admin may not know of (case-visibility.ts).
 */
@AdminController('compliance')
export class AdminComplianceController {
  constructor(private readonly compliance: AdminComplianceService) {}

  @Get()
  @RequirePermission('compliance:view')
  list(
    @Query() query: AdminCasesQueryDto,
    @CurrentAdmin() { actor }: SignedInContext,
  ) {
    return this.compliance.list(actor, query);
  }

  @Get('summary')
  @RequirePermission('compliance:view')
  async summary(@CurrentAdmin() { actor }: SignedInContext) {
    return { data: await this.compliance.summary(actor) };
  }

  @Get('assignees')
  @RequirePermission('compliance:manage')
  async assignees(@CurrentAdmin() { actor }: SignedInContext) {
    return { data: await this.compliance.assignees(actor) };
  }

  @Post()
  @RequirePermission('compliance:manage')
  @WithoutStepUp()
  async open(
    @IdempotencyKey() key: string,
    @Body() dto: OpenCaseDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.compliance.open(admin, key, dto) };
  }

  @Get(':id')
  @RequirePermission('compliance:view')
  async get(
    @Param('id', IdPipe) id: string,
    @CurrentAdmin() { actor }: SignedInContext,
  ) {
    return { data: await this.compliance.get(actor, id) };
  }

  @Get(':id/assignees')
  @RequirePermission('compliance:manage')
  async assigneesOf(
    @Param('id', IdPipe) id: string,
    @CurrentAdmin() { actor }: SignedInContext,
  ) {
    return { data: await this.compliance.assignees(actor, id) };
  }

  @Post(':id/notes')
  @RequirePermission('compliance:manage')
  @WithoutStepUp()
  async note(
    @Param('id', IdPipe) id: string,
    @IdempotencyKey() key: string,
    @Body() { note }: StaffNoteDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.compliance.note(admin, id, key, note) };
  }

  @Post(':id/assign')
  @HttpCode(200)
  @RequirePermission('compliance:manage')
  @WithoutStepUp()
  async assign(
    @Param('id', IdPipe) id: string,
    @Body() dto: AssignDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.compliance.assign(admin, id, dto) };
  }

  /** Asks for a fresh code only when the type changes into or out of SUSPICIOUS_ACTIVITY. */
  @Post(':id/update')
  @HttpCode(200)
  @RequirePermission('compliance:manage')
  @WithoutStepUp()
  async update(
    @Param('id', IdPipe) id: string,
    @Body() dto: UpdateCaseDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.compliance.update(admin, id, dto) };
  }

  @Post(':id/links')
  @HttpCode(200)
  @RequirePermission('compliance:manage')
  @WithoutStepUp()
  async link(
    @Param('id', IdPipe) id: string,
    @Body() dto: CaseLinkDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.compliance.link(admin, id, dto) };
  }

  @Post(':id/report')
  @HttpCode(200)
  @RequirePermission('compliance:manage')
  @RequireStepUp()
  async report(
    @Param('id', IdPipe) id: string,
    @Body() dto: ReportCaseDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.compliance.report(admin, id, dto) };
  }

  @Post(':id/close')
  @HttpCode(200)
  @RequirePermission('compliance:manage')
  @RequireStepUp()
  async close(
    @Param('id', IdPipe) id: string,
    @Body() dto: CloseCaseDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.compliance.close(admin, id, dto) };
  }
}
