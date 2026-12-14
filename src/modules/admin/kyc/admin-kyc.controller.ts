import { Body, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequirePermission,
  RequireStepUp,
  type SignedInContext,
  WithoutStepUp,
} from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import { AdminReasonDto } from '../shared/list.dto';
import { AdminKycQueryDto } from './admin-kyc.dto';
import { AdminKycService } from './admin-kyc.service';
import { IdPipe } from '../shared/id.pipe';

@AdminController('kyc')
export class AdminKycController {
  constructor(private readonly kyc: AdminKycService) {}

  @Get()
  @RequirePermission('kyc:view')
  list(@Query() query: AdminKycQueryDto) {
    return this.kyc.list(query);
  }

  @Get('summary')
  @RequirePermission('kyc:view')
  async summary() {
    return { data: await this.kyc.summary() };
  }

  @Get(':customerId')
  @RequirePermission('kyc:view')
  async get(
    @Param('customerId', IdPipe) customerId: string,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.kyc.get(admin, customerId) };
  }

  /** The only route that gives the name on an ID. A POST: each look is an entry in the audit log. */
  @Post(':customerId/name-on-id')
  @HttpCode(200)
  @RequirePermission('kyc:manage')
  @WithoutStepUp()
  async nameOnId(
    @Param('customerId', IdPipe) customerId: string,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.kyc.nameOnId(admin, customerId) };
  }

  @Post(':customerId/refuse')
  @HttpCode(200)
  @RequirePermission('kyc:manage')
  @RequireStepUp()
  async refuse(
    @Param('customerId', IdPipe) customerId: string,
    @Body() { reason }: AdminReasonDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.kyc.refuse(admin, customerId, reason) };
  }

  /** Answers with the proposal, which now waits in Approvals for somebody else. */
  @Post(':customerId/proposals')
  @RequirePermission('kyc:manage')
  @RequireStepUp()
  async propose(
    @Param('customerId', IdPipe) customerId: string,
    @Body() { reason }: AdminReasonDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.kyc.proposeApproval(admin, customerId, reason) };
  }
}
