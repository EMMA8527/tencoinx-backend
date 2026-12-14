import { Get, Query } from '@nestjs/common';
import { RequirePermission } from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import { AdminWalletsQueryDto } from './admin-wallets.dto';
import { AdminWalletsService } from './admin-wallets.service';

@AdminController('wallets')
export class AdminWalletsController {
  constructor(private readonly wallets: AdminWalletsService) {}

  @Get()
  @RequirePermission('transactions:view')
  list(@Query() query: AdminWalletsQueryDto) {
    return this.wallets.list(query);
  }

  @Get('summary')
  @RequirePermission('transactions:view')
  async summary() {
    return { data: await this.wallets.summary() };
  }
}
