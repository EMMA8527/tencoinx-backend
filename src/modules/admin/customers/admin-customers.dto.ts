import { AccountStatus, KycStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import {
  AdminDatedPageDto,
  AdminReasonDto,
  emptyIsNone,
} from '../shared/list.dto';

export class AdminCustomersQueryDto extends AdminDatedPageDto {
  @IsOptional()
  @IsString()
  @MaxLength(254)
  @Transform(emptyIsNone)
  search?: string;

  @IsOptional()
  @IsEnum(AccountStatus)
  @Transform(emptyIsNone)
  status?: AccountStatus;

  @IsOptional()
  @IsEnum(KycStatus)
  @Transform(emptyIsNone)
  kycStatus?: KycStatus;

  @IsOptional()
  @Matches(/^[A-Z]{2}$/, { message: 'country must be a two-letter code' })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() || undefined : value,
  )
  country?: string;
}

export class ChangeCustomerStatusDto extends AdminReasonDto {
  /** The status the admin saw. The change is refused when it is no longer so. */
  @IsEnum(AccountStatus)
  currentStatus: AccountStatus;

  @IsEnum(AccountStatus)
  status: AccountStatus;
}
