import {
  Body,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  CurrentAdmin,
  RequirePermission,
  RequireStepUp,
  type SignedInContext,
} from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import { CreateRoleDto, UpdateRoleDto } from './admin-roles.dto';
import { AdminRolesService } from './admin-roles.service';
import { IdPipe } from '../shared/id.pipe';

@AdminController('roles')
export class AdminRolesController {
  constructor(private readonly roles: AdminRolesService) {}

  @Get()
  @RequirePermission('team:view')
  async list() {
    return { data: await this.roles.list() };
  }

  @Post()
  @HttpCode(200)
  @RequirePermission('team:manage')
  @RequireStepUp()
  async create(
    @Body() dto: CreateRoleDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.roles.create(admin, dto) };
  }

  @Patch(':id')
  @RequirePermission('team:manage')
  @RequireStepUp()
  async update(
    @Param('id', IdPipe) id: string,
    @Body() dto: UpdateRoleDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.roles.update(admin, id, dto) };
  }

  @Delete(':id')
  @RequirePermission('team:manage')
  @RequireStepUp()
  async remove(
    @Param('id', IdPipe) id: string,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    await this.roles.remove(admin, id);
    return { data: {} };
  }
}

@AdminController('permissions')
export class AdminPermissionsController {
  constructor(private readonly roles: AdminRolesService) {}

  @Get()
  @RequirePermission('team:view')
  list() {
    return { data: this.roles.permissions() };
  }
}
