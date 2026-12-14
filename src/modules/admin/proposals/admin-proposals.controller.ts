import { Body, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAnyPermission,
  RequireStepUp,
  type SignedInContext,
} from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import {
  AdminProposalsQueryDto,
  ApproveProposalDto,
  RefuseProposalDto,
} from './admin-proposals.dto';
import { AdminProposals } from './admin-proposals.service';
import {
  MAY_DECIDE_SOME,
  MAY_PROPOSE_SOME,
  MAY_SEE_SOME,
} from './proposal-kinds';
import { IdPipe } from '../shared/id.pipe';

/** What these routes ask for opens them; each proposal then asks for the permission of its own kind (AdminProposals). */
@AdminController('proposals')
export class AdminProposalsController {
  constructor(private readonly proposals: AdminProposals) {}

  @Get()
  @RequireAnyPermission(...MAY_SEE_SOME)
  list(
    @Query() query: AdminProposalsQueryDto,
    @CurrentAdmin() { actor }: SignedInContext,
  ) {
    return this.proposals.list(actor, query);
  }

  @Get(':id')
  @RequireAnyPermission(...MAY_SEE_SOME)
  async get(
    @Param('id', IdPipe) id: string,
    @CurrentAdmin() { actor }: SignedInContext,
  ) {
    return { data: await this.proposals.get(actor, id) };
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequireAnyPermission(...MAY_DECIDE_SOME)
  @RequireStepUp()
  async approve(
    @Param('id', IdPipe) id: string,
    @Body() { note }: ApproveProposalDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.proposals.approve(admin, id, note ?? null) };
  }

  @Post(':id/refuse')
  @HttpCode(200)
  @RequireAnyPermission(...MAY_DECIDE_SOME)
  @RequireStepUp()
  async refuse(
    @Param('id', IdPipe) id: string,
    @Body() { note }: RefuseProposalDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.proposals.refuse(admin, id, note) };
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  @RequireAnyPermission(...MAY_PROPOSE_SOME)
  @RequireStepUp()
  async withdraw(
    @Param('id', IdPipe) id: string,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.proposals.withdraw(admin, id) };
  }
}
