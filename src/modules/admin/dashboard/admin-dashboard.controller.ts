import { Get } from '@nestjs/common';
import {
  AnyAdmin,
  CurrentAdmin,
  type SignedInContext,
} from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import { AdminDashboardService } from './admin-dashboard.service';

/** Open to every admin: each block asks for its own permission, and is null without it. */
@AdminController('dashboard')
export class AdminDashboardController {
  constructor(private readonly dashboard: AdminDashboardService) {}

  @Get()
  @AnyAdmin()
  async read(@CurrentAdmin() { actor }: SignedInContext) {
    return { data: await this.dashboard.read(actor) };
  }
}
