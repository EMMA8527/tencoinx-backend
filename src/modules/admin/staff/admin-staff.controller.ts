import { Body, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequirePermission,
  RequireStepUp,
  type SignedInContext,
} from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import { AdminReasonDto } from '../shared/list.dto';
import {
  AdminStaffQueryDto,
  ChangeStaffRoleDto,
  InviteStaffDto,
} from './admin-staff.dto';
import { AdminStaffService } from './admin-staff.service';
import { IdPipe } from '../shared/id.pipe';

@AdminController('staff')
export class AdminStaffController {
  constructor(private readonly staff: AdminStaffService) {}

  @Get()
  @RequirePermission('team:view')
  list(@Query() query: AdminStaffQueryDto) {
    return this.staff.list(query);
  }

  @Get(':id')
  @RequirePermission('team:view')
  async get(@Param('id', IdPipe) id: string) {
    return { data: await this.staff.get(id) };
  }

  @Post('invitations')
  @HttpCode(200)
  @RequirePermission('team:invite')
  @RequireStepUp()
  async invite(
    @Body() dto: InviteStaffDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.staff.invite(admin, dto) };
  }

  @Post(':id/resend-invitation')
  @HttpCode(200)
  @RequirePermission('team:invite')
  @RequireStepUp()
  async resend(
    @Param('id', IdPipe) id: string,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.staff.resendInvitation(admin, id) };
  }

  @Patch(':id/role')
  @RequirePermission('team:manage')
  @RequireStepUp()
  async changeRole(
    @Param('id', IdPipe) id: string,
    @Body() { roleId }: ChangeStaffRoleDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.staff.changeRole(admin, id, roleId) };
  }

  @Post(':id/disable')
  @HttpCode(200)
  @RequirePermission('team:manage')
  @RequireStepUp()
  async disable(
    @Param('id', IdPipe) id: string,
    @Body() { reason }: AdminReasonDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.staff.disable(admin, id, reason) };
  }

  @Post(':id/enable')
  @HttpCode(200)
  @RequirePermission('team:manage')
  @RequireStepUp()
  async enable(
    @Param('id', IdPipe) id: string,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.staff.enable(admin, id) };
  }

  @Post(':id/reset-authenticator')
  @HttpCode(200)
  @RequirePermission('team:manage')
  @RequireStepUp()
  async resetAuthenticator(
    @Param('id', IdPipe) id: string,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.staff.resetAuthenticator(admin, id) };
  }
}
