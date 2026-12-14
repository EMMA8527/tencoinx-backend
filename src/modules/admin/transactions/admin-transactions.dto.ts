import { TransactionStatus, TransactionType } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { AdminDatedPageDto, emptyIsNone } from '../shared/list.dto';

/** Which table a transaction is in. A crypto sale is a TRADE, and the transfer it sends a CRYPTO one. */
export const TRANSACTION_KINDS = ['FIAT', 'CRYPTO', 'TRADE'] as const;
export type TransactionKind = (typeof TRANSACTION_KINDS)[number];

export class AdminTransactionsQueryDto extends AdminDatedPageDto {
  @IsOptional()
  @IsIn(TRANSACTION_KINDS)
  @Transform(emptyIsNone)
  kind?: TransactionKind;

  @IsOptional()
  @IsEnum(TransactionType)
  @Transform(emptyIsNone)
  type?: TransactionType;

  @IsOptional()
  @IsEnum(TransactionStatus)
  @Transform(emptyIsNone)
  status?: TransactionStatus;

  @IsOptional()
  @Matches(/^[A-Z0-9]{2,15}$/, {
    message: 'currency must be a currency or token code',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() || undefined : value,
  )
  currency?: string;

  @IsOptional()
  @IsUUID()
  @Transform(emptyIsNone)
  customerId?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  @Transform(emptyIsNone)
  needsReview?: 'true' | 'false';

  /** Only those still open this many hours after they were made (B331). */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  @Transform(({ value }: { value: unknown }) =>
    value === '' ? undefined : Number(value),
  )
  openForHours?: number;

  @IsOptional()
  @IsString()
  @MaxLength(254)
  @Transform(emptyIsNone)
  search?: string;
}

export class AdminPeriodDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  @Transform(emptyIsNone)
  from?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  @Transform(emptyIsNone)
  to?: string;
}
