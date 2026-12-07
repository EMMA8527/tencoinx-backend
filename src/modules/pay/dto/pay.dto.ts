import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumberString,
  IsOptional,
  IsString,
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
    example: '507f1f77bcf86cd799439011',
    description:
      'Saved payout account ID — withdrawal method is inferred from this account',
  })
  @IsString()
  @IsNotEmpty()
  payoutAccountId: string;

  @ApiProperty({ example: '1234' })
  @IsString()
  @IsNotEmpty()
  pin: string;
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
  @ApiProperty({ example: '507f1f77bcf86cd799439011' })
  @IsString()
  @IsNotEmpty()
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
  search?: string;
}

