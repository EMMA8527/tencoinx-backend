import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';
import { trimmed } from '../auth/admin-auth.dto';
import { AdminPageDto, AdminReasonDto, emptyIsNone } from '../shared/list.dto';
import {
  REVIEW_PROPOSALS,
  REVIEW_SOURCES,
  type ReviewProposal,
  type ReviewSource,
} from './review-rules';

export class AdminReviewsQueryDto extends AdminPageDto {
  @IsOptional()
  @IsIn(REVIEW_SOURCES)
  @Transform(emptyIsNone)
  source?: ReviewSource;

  /** One of our reason codes. One that no item has finds nothing. */
  @IsOptional()
  @Matches(/^[A-Za-z][A-Za-z_-]{1,59}$/)
  @Transform(emptyIsNone)
  reason?: string;

  @IsOptional()
  @Matches(/^[A-Za-z0-9]{2,12}$/)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() || undefined : value,
  )
  currency?: string;

  @IsOptional()
  @IsUUID()
  @Transform(emptyIsNone)
  customerId?: string;
}

export class ProposeForReviewDto extends AdminReasonDto {
  @IsIn(REVIEW_PROPOSALS)
  action: ReviewProposal;

  /** CLOSE of an unmatched deposit: the provider's reference of the refund that sent the money back. */
  @IsOptional()
  @Transform(trimmed)
  @Matches(/^[A-Za-z0-9][A-Za-z0-9 ._/-]{2,99}$/, {
    message: 'refundReference must be 3 to 100 letters, digits, ., _, / or -',
  })
  refundReference?: string;

  /** CREDIT_DEPOSIT, when nobody is known to own the deposit. */
  @IsOptional()
  @IsUUID()
  customerId?: string;
}
