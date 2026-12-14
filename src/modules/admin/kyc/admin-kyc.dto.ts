import { Transform } from 'class-transformer';
import {
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { AdminDatedPageDto, emptyIsNone } from '../shared/list.dto';
import { KYC_STATUSES, type KycCheckStatus } from './identity-checks';

export class AdminKycQueryDto extends AdminDatedPageDto {
  @IsOptional()
  @IsIn(KYC_STATUSES)
  @Transform(emptyIsNone)
  status?: KycCheckStatus;

  /** ISO 3166 alpha-2: the customer's country. */
  @IsOptional()
  @Matches(/^[A-Z]{2}$/)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() || undefined : value,
  )
  country?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Transform(emptyIsNone)
  search?: string;
}
