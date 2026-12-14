import {
  Body,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  CurrentAdmin,
  RequirePermission,
  RequireStepUp,
  type SignedInContext,
} from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import { AdminReasonDto } from '../shared/list.dto';
import { AdminKycQueryDto } from './admin-kyc.dto';
import { AdminKycService } from './admin-kyc.service';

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
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.kyc.get(admin, customerId) };
  }

  @Post(':customerId/refuse')
  @HttpCode(200)
  @RequirePermission('kyc:manage')
  @RequireStepUp()
  async refuse(
    @Param('customerId', ParseUUIDPipe) customerId: string,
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
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() { reason }: AdminReasonDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.kyc.proposeApproval(admin, customerId, reason) };
  }
}
