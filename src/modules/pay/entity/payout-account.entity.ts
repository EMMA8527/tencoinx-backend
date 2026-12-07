import { ApiProperty } from '@nestjs/swagger';
import { PaymentMethodType } from '@prisma/client';
import { Exclude, Expose } from 'class-transformer';
import { IsBoolean, IsDate, IsString } from 'class-validator';

@Exclude()
export class PayoutAccountEntity {
  constructor(data: any) {
    Object.assign(this, data);
  }

  @Expose()
  @IsString()
  @ApiProperty({
    example: '123e4567-e89b-12d3-a456-426614174000',
    description: 'Payout account ID',
  })
  id: string;

  @Expose()
  @IsString()
  @ApiProperty({
    example: 'Access Bank',
    description: 'Bank or mobile money provider name',
  })
  bankName: string;

  @Expose()
  @IsString()
  @ApiProperty({
    example: 'John Doe',
    description: 'Account name',
  })
  accountName: string;

  @Expose()
  @IsString()
  @ApiProperty({
    example: '1234567890',
    description: 'Account or phone number',
  })
  accountNumber: string;

  @Expose()
  @IsString()
  @ApiProperty({
    example: 'NGN',
    description: 'Currency',
  })
  currency: string;

  @Expose()
  @IsString()
  @ApiProperty({
    example: 'BANK_TRANSFER',
    description: 'Payment method type',
  })
  paymentMethod: PaymentMethodType;

  @Expose()
  @IsString()
  @ApiProperty({
    example: '123e4567-e89b-12d3-a456-426614174000',
    description: 'Payment method ID',
  })
  paymentMethodId: string;

  @Expose()
  @IsBoolean()
  @ApiProperty({
    example: true,
    description: 'Is default payout account',
  })
  isDefault: boolean;

  @Expose()
  @IsDate()
  @ApiProperty({
    example: '2022-01-01T00:00:00.000Z',
    description: 'Created at',
  })
  createdAt: Date | null;
}

@Exclude()
export class MobileMoneyEntity {
  constructor(data: any) {
    Object.assign(this, data);
  }

  @Expose()
  @IsString()
  @ApiProperty({
    example: '123e4567-e89b-12d3-a456-426614174000',
    description: 'Payout account ID',
  })
  id: string;

  @Expose()
  @IsString()
  @ApiProperty({
    example: 'MTN',
    description: 'Mobile money provider',
  })
  bankName: string;

  @Expose()
  @IsString()
  @ApiProperty({
    example: 'John Doe',
    description: 'Account name',
  })
  accountName: string;

  @Expose()
  @IsString()
  @ApiProperty({
    example: '08012345678',
    description: 'Phone number',
  })
  accountNumber: string;

  @Expose()
  @IsString()
  @ApiProperty({
    example: 'NGN',
    description: 'Currency',
  })
  currency: string;

  @Expose()
  @IsString()
  @ApiProperty({
    example: 'MOBILE_MONEY',
    description: 'Payment method type',
  })
  paymentMethod: PaymentMethodType;

  @Expose()
  @IsString()
  @ApiProperty({
    example: '123e4567-e89b-12d3-a456-426614174000',
    description: 'Payment method ID',
  })
  paymentMethodId: string;

  @Expose()
  @IsBoolean()
  @ApiProperty({
    example: true,
    description: 'Is default',
  })
  isDefault: boolean;

  @Expose()
  @IsDate()
  @ApiProperty({
    example: '2022-01-01T00:00:00.000Z',
    description: 'Created at',
  })
  createdAt: Date | null;
}
