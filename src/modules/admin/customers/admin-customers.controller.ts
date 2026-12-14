import { Body, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequirePermission,
  RequireStepUp,
  type SignedInContext,
} from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import { AdminPageDto, AdminReasonDto } from '../shared/list.dto';
import {
  AdminCustomersQueryDto,
  ChangeCustomerStatusDto,
} from './admin-customers.dto';
import { AdminCustomersService } from './admin-customers.service';
import { IdPipe } from '../shared/id.pipe';

@AdminController('customers')
export class AdminCustomersController {
  constructor(private readonly customers: AdminCustomersService) {}

  @Get()
  @RequirePermission('customers:view')
  list(@Query() query: AdminCustomersQueryDto) {
    return this.customers.list(query);
  }

  @Get('summary')
  @RequirePermission('customers:view')
  async summary() {
    return { data: await this.customers.summary() };
  }

  @Get(':id')
  @RequirePermission('customers:view')
  async get(@Param('id', IdPipe) id: string) {
    return { data: await this.customers.get(id) };
  }

  @Get(':id/private')
  @RequirePermission('customers:view_private')
  async contact(
    @Param('id', IdPipe) id: string,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.customers.contact(admin, id) };
  }

  @Get(':id/activity')
  @RequirePermission('customers:view')
  activity(@Param('id', IdPipe) id: string, @Query() query: AdminPageDto) {
    return this.customers.activity(id, query);
  }

  @Post(':id/status')
  @HttpCode(200)
  @RequirePermission('customers:manage')
  @RequireStepUp()
  async changeStatus(
    @Param('id', IdPipe) id: string,
    @Body() dto: ChangeCustomerStatusDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.customers.changeStatus(admin, id, dto) };
  }

  @Post(':id/sign-out-all')
  @HttpCode(200)
  @RequirePermission('customers:manage')
  @RequireStepUp()
  async signOutAll(
    @Param('id', IdPipe) id: string,
    @Body() { reason }: AdminReasonDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    await this.customers.signOutAll(admin, id, reason);
    return { data: {} };
  }
}
