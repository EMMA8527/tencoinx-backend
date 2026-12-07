import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsNumber, IsString, IsOptional, IsIn } from 'class-validator';
import { Type } from 'class-transformer';

export class BuyCryptoDto {
  @IsString()
  @IsNotEmpty()
  idempotencyKey: string;

  @ApiProperty()
  @IsNumber()
  @IsNotEmpty()
  amount: number;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  token: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  network: string;

  @ApiProperty({ required: false, description: 'Defaults to the user\'s wallet on the selected network' })
  @IsString()
  @IsOptional()
  walletAddress?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  pin: string;
}

export class SellCryptoDto {
  @IsString()
  @IsNotEmpty()
  idempotencyKey: string;

  @ApiProperty()
  @IsNumber()
  @IsNotEmpty()
  amount: number;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  token: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  network: string;

  @ApiProperty()
  @IsString()
  @IsOptional()
  refundAddress?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  pin: string;
}

export class GetTradeAssetsDto {
  @ApiProperty({ enum: ['buy', 'sell'] })
  @IsString()
  @IsIn(['buy', 'sell'])
  @IsNotEmpty()
  action: 'buy' | 'sell';
}

export class GetTradeQuoteDto {
  @ApiProperty({ enum: ['buy', 'sell'] })
  @IsString()
  @IsIn(['buy', 'sell'])
  @IsNotEmpty()
  action: 'buy' | 'sell';

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  token: string;

  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  network?: string;

  @ApiProperty()
  @Type(() => Number)
  @IsNumber()
  @IsNotEmpty()
  amount: number;

  @ApiProperty({ required: false, enum: ['fiat', 'crypto'] })
  @IsString()
  @IsOptional()
  amountType?: 'fiat' | 'crypto';

  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  currency?: string;
}

export class GetTradeRatesDto {
  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  currency?: string;
}
