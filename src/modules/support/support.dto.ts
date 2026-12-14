import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SupportTicketCategory, TransactionKind } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { MAX_MESSAGE, MAX_SUBJECT } from './support-rules';

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class SupportTicketsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;

  @ApiPropertyOptional({ default: 20, maximum: 50 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit: number = 20;
}

export class SupportMessagesQueryDto {
  @ApiPropertyOptional({ description: 'nextCursor of the page before' })
  @IsOptional()
  @Matches(/^\d{1,9}$/, { message: 'cursor is not valid' })
  cursor?: string;

  @ApiPropertyOptional({ default: 50, maximum: 100 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 50;
}

export class TransactionRefDto {
  @ApiProperty({ enum: TransactionKind })
  @IsEnum(TransactionKind)
  kind: TransactionKind;

  @ApiProperty()
  @IsUUID()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  )
  id: string;
}

export class SupportMessageDto {
  @ApiProperty({ maxLength: MAX_MESSAGE })
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_MESSAGE)
  message: string;
}

export class OpenSupportTicketDto extends SupportMessageDto {
  @ApiProperty({ enum: SupportTicketCategory })
  @IsEnum(SupportTicketCategory)
  category: SupportTicketCategory;

  @ApiProperty({ maxLength: MAX_SUBJECT })
  @Transform(trimmed)
  @IsString()
  @MinLength(3)
  @MaxLength(MAX_SUBJECT)
  subject: string;

  @ApiPropertyOptional({
    type: TransactionRefDto,
    description: 'One of your own transactions that this is about',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => TransactionRefDto)
  transaction?: TransactionRefDto;
}
