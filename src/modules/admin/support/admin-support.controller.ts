import { Body, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { IdempotencyKey } from '../../../common/decorators/idempotency-key.decorator';
import {
  CurrentAdmin,
  RequirePermission,
  type SignedInContext,
  WithoutStepUp,
} from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import { IdPipe } from '../shared/id.pipe';
import { AdminReasonDto } from '../shared/list.dto';
import {
  AdminTicketQueryDto,
  AdminTicketsQueryDto,
  AssignDto,
  ResolveTicketDto,
  StaffNoteDto,
  TicketReplyDto,
  UpdateTicketDto,
} from './admin-support.dto';
import { AdminSupportService } from './admin-support.service';

/** D-035. Every write answers with the whole ticket as it is then. */
@AdminController('support')
export class AdminSupportController {
  constructor(private readonly support: AdminSupportService) {}

  @Get()
  @RequirePermission('support:view')
  list(
    @Query() query: AdminTicketsQueryDto,
    @CurrentAdmin() { actor }: SignedInContext,
  ) {
    return this.support.list(actor, query);
  }

  @Get('summary')
  @RequirePermission('support:view')
  async summary(@CurrentAdmin() { actor }: SignedInContext) {
    return { data: await this.support.summary(actor) };
  }

  @Get('assignees')
  @RequirePermission('support:manage')
  async assignees() {
    return { data: await this.support.assignees() };
  }

  @Get(':id')
  @RequirePermission('support:view')
  async get(
    @Param('id', IdPipe) id: string,
    @Query() { before }: AdminTicketQueryDto,
    @CurrentAdmin() { actor }: SignedInContext,
  ) {
    return { data: await this.support.get(actor, id, before) };
  }

  @Post(':id/replies')
  @RequirePermission('support:manage')
  @WithoutStepUp()
  async reply(
    @Param('id', IdPipe) id: string,
    @IdempotencyKey() key: string,
    @Body() { message }: TicketReplyDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.support.reply(admin, id, key, message) };
  }

  @Post(':id/notes')
  @RequirePermission('support:manage')
  @WithoutStepUp()
  async note(
    @Param('id', IdPipe) id: string,
    @IdempotencyKey() key: string,
    @Body() { note }: StaffNoteDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.support.note(admin, id, key, note) };
  }

  @Post(':id/assign')
  @HttpCode(200)
  @RequirePermission('support:manage')
  @WithoutStepUp()
  async assign(
    @Param('id', IdPipe) id: string,
    @Body() dto: AssignDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.support.assign(admin, id, dto) };
  }

  @Post(':id/update')
  @HttpCode(200)
  @RequirePermission('support:manage')
  @WithoutStepUp()
  async update(
    @Param('id', IdPipe) id: string,
    @Body() dto: UpdateTicketDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.support.update(admin, id, dto) };
  }

  @Post(':id/resolve')
  @HttpCode(200)
  @RequirePermission('support:manage')
  @WithoutStepUp()
  async resolve(
    @Param('id', IdPipe) id: string,
    @Body() { messageCount }: ResolveTicketDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.support.resolve(admin, id, messageCount) };
  }

  @Post(':id/refer')
  @HttpCode(200)
  @RequirePermission('support:manage')
  @WithoutStepUp()
  async refer(
    @Param('id', IdPipe) id: string,
    @Body() { reason }: AdminReasonDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.support.refer(admin, id, reason) };
  }
}
