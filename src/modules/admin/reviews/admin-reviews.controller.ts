import {
  Body,
  Get,
  HttpCode,
  Param,
  ParseEnumPipe,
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
import { AdminReviewsQueryDto, ProposeForReviewDto } from './admin-reviews.dto';
import { AdminReviewsService } from './admin-reviews.service';
import { REVIEW_SOURCES, type ReviewSource } from './review-rules';
import { IdPipe } from '../shared/id.pipe';

const Source = () =>
  Param(
    'source',
    new ParseEnumPipe(
      Object.fromEntries(REVIEW_SOURCES.map((source) => [source, source])),
    ),
  );

@AdminController('reviews')
export class AdminReviewsController {
  constructor(private readonly reviews: AdminReviewsService) {}

  @Get()
  @RequirePermission('reviews:view')
  list(@Query() query: AdminReviewsQueryDto) {
    return this.reviews.list(query);
  }

  @Get('summary')
  @RequirePermission('reviews:view')
  async summary() {
    return { data: await this.reviews.summary() };
  }

  @Get(':source/:id')
  @RequirePermission('reviews:view')
  async get(
    @Source() source: ReviewSource,
    @Param('id', IdPipe) id: string,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.reviews.get(admin, { source, id }) };
  }

  @Post(':source/:id/look-again')
  @HttpCode(200)
  @RequirePermission('reviews:manage')
  @RequireStepUp()
  async lookAgain(
    @Source() source: ReviewSource,
    @Param('id', IdPipe) id: string,
    @Body() { reason }: AdminReasonDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    await this.reviews.lookAgain(admin, { source, id }, reason);
    return { data: {} };
  }

  /** Answers with the proposal, which now waits in Approvals for somebody else. */
  @Post(':source/:id/proposals')
  @RequirePermission('reviews:manage')
  @RequireStepUp()
  async propose(
    @Source() source: ReviewSource,
    @Param('id', IdPipe) id: string,
    @Body() dto: ProposeForReviewDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.reviews.propose(admin, { source, id }, dto) };
  }
}
