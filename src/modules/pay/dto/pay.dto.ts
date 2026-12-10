import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumberString,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Type } from 'class-transformer';

const SEARCH_METHODS = ['username', 'email', 'phone', 'uid'] as const;
const NOTIFICATION_TYPES = [
  'WITHDRAW',
  'DEPOSIT_BANK_TRANSFER',
  'MOBILE_MONEY_WITHDRAW',
  'GENERAL',
  'SYSTEM',
] as const;

export class InitiateWithdrawDto {
  @ApiProperty({ example: '10000.00' })
  @IsNumberString()
  amount: string;

  @ApiProperty({
    example: '01a25550-7f69-731c-8d11-705c22f5f9b5',
    description:
      'Saved payout account ID — withdrawal method is inferred from this account',
  })
  @IsUUID()
  payoutAccountId: string;

  @ApiProperty({ example: '1234' })
  @IsString()
  @IsNotEmpty()
  pin: string;

  @ApiPropertyOptional({
    example: '0193b6a2-6f1e-7c3a-9d4e-2b8f5a1c7e90',
    description:
      'Optional. Generate one per attempt and resend it on retry: a repeat with the same key returns the first result ' +
      'and moves no money again. Reusing a key for a different amount or recipient is refused (409).',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,128}$/, {
    message: 'idempotencyKey must be 8-128 letters, digits, - or _',
  })
  idempotencyKey?: string;
}

export class FindRecipientDto {
  @ApiProperty({ enum: SEARCH_METHODS })
  @IsEnum(SEARCH_METHODS)
  searchBy: (typeof SEARCH_METHODS)[number];

  @ApiProperty({ example: 'janedoe' })
  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(120)
  query: string;
}

export class SendMoneyDto {
  @ApiProperty({ example: '01a25550-7f69-731c-8d11-705c22f5f9b5' })
  @IsUUID()
  receiverId: string;

  @ApiProperty({ example: '5000.00' })
  @IsNumberString()
  amount: string;

  @ApiProperty({ example: '1234' })
  @IsString()
  @IsNotEmpty()
  pin: string;

  @ApiPropertyOptional({ example: 'Lunch split' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;

  @ApiPropertyOptional({
    example: '0193b6a2-6f1e-7c3a-9d4e-2b8f5a1c7e90',
    description:
      'Optional. Generate one per attempt and resend it on retry: a repeat with the same key returns the first result ' +
      'and moves no money again. Reusing a key for a different amount or recipient is refused (409).',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,128}$/, {
    message: 'idempotencyKey must be 8-128 letters, digits, - or _',
  })
  idempotencyKey?: string;
}

export class CreateNotificationDto {
  @ApiProperty({ enum: NOTIFICATION_TYPES, example: 'GENERAL' })
  @IsEnum(NOTIFICATION_TYPES)
  type: (typeof NOTIFICATION_TYPES)[number];

  @ApiProperty({ example: 'Deposit received' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  title: string;

  @ApiProperty({ example: 'Your bank transfer deposit of ₦5,000 was credited.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  body: string;
}

export class TransactionHistoryQueryDto {
  @ApiPropertyOptional({ example: 20, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ example: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ enum: ['DEPOSIT', 'WITHDRAW', 'SEND', 'RECEIVE'] })
  @IsOptional()
  @IsEnum(['DEPOSIT', 'WITHDRAW', 'SEND', 'RECEIVE'])
  type?: 'DEPOSIT' | 'WITHDRAW' | 'SEND' | 'RECEIVE';

  @ApiPropertyOptional({
    enum: ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED'],
  })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiPropertyOptional({
    description: 'Period filter: week, month, year, all',
    example: 'month',
  })
  @IsOptional()
  @IsString()
  period?: string;

  @ApiPropertyOptional({
    description: 'Search by reference, recipient, note, description',
    example: 'transfer',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

