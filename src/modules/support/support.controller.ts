import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { IdempotencyKey } from '../../common/decorators/idempotency-key.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { AllowSupportSession } from '../../common/guards/support-session.decorator';
import { UserRateLimit } from '../../common/throttle/user-rate-limit.guard';
import type { AuthRequest } from '../../common/types/guards.types';
import { IdPipe } from '../admin/shared/id.pipe';
import {
  OpenSupportTicketDto,
  SupportMessageDto,
  SupportMessagesQueryDto,
  SupportTicketsQueryDto,
} from './support.dto';
import { SupportService } from './support.service';

const NeedsKey = () =>
  ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description:
      '8-128 letters, digits, - or _. The same key again answers with what the first call made.',
  });

/** D-035: the customer's support requests. Open to the support-only session of a frozen account too (D-039). */
@ApiTags('Support')
@ApiBearerAuth()
@UseGuards(AuthGuard)
@Controller('support/tickets')
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Get()
  @AllowSupportSession()
  @ApiOperation({ summary: 'Your support requests, the latest first' })
  list(@Req() { user }: AuthRequest, @Query() query: SupportTicketsQueryDto) {
    return this.support.list(user.id, query);
  }

  @Get('unread')
  @AllowSupportSession()
  @ApiOperation({ summary: 'How many have an answer you have not read' })
  async unread(@Req() { user }: AuthRequest) {
    return { data: await this.support.unread(user.id) };
  }

  @Post()
  @AllowSupportSession()
  @UserRateLimit('supportMessage')
  @NeedsKey()
  @ApiOperation({ summary: 'Ask for help' })
  open(
    @Req() { user }: AuthRequest,
    @IdempotencyKey() key: string,
    @Body() dto: OpenSupportTicketDto,
  ) {
    return this.support.open(user.id, key, dto);
  }

  @Get(':id')
  @AllowSupportSession()
  @ApiOperation({
    summary: 'One request with its messages, oldest first. Marks it read',
  })
  get(
    @Req() { user }: AuthRequest,
    @Param('id', IdPipe) id: string,
    @Query() query: SupportMessagesQueryDto,
  ) {
    return this.support.get(user.id, id, query);
  }

  @Post(':id/messages')
  @AllowSupportSession()
  @UserRateLimit('supportMessage')
  @NeedsKey()
  @ApiOperation({ summary: 'Write in a request. 409 once it is closed' })
  async write(
    @Req() { user }: AuthRequest,
    @Param('id', IdPipe) id: string,
    @IdempotencyKey() key: string,
    @Body() { message }: SupportMessageDto,
  ) {
    return { data: await this.support.write(user.id, id, key, message) };
  }

  @Post(':id/close')
  @AllowSupportSession()
  @HttpCode(200)
  @ApiOperation({ summary: 'Close a request for good' })
  async close(@Req() { user }: AuthRequest, @Param('id', IdPipe) id: string) {
    return { data: await this.support.close(user.id, id) };
  }
}
