import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { CHAIN_NAME } from '../lib/chains';
import { CHAIN_MESSAGE } from './wallets.dto';

/** A plain decimal: no sign, exponent, or 0x / 0b / 0o prefix (B42). */
const PLAIN_DECIMAL = /^\d{1,40}(?:\.\d{1,40})?$/;

export class GetWithdrawAssetsDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  idempotencyKey: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  token: string;

  @IsString()
  @IsNotEmpty()
  @Matches(CHAIN_NAME, { message: CHAIN_MESSAGE })
  chain: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  address: string;

  @IsString()
  @IsNotEmpty()
  @Matches(PLAIN_DECIMAL, {
    message: 'amount must be a plain decimal number, e.g. 12.5',
  })
  amount: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  note?: string;

  @IsString()
  @IsNotEmpty()
  pin: string;
}

export class EstimateWithdrawFeeDto {
  @IsString()
  @IsNotEmpty()
  token: string;

  @IsString()
  @IsNotEmpty()
  @Matches(CHAIN_NAME, { message: CHAIN_MESSAGE })
  chain: string;

  @IsString()
  @IsNotEmpty()
  address: string;

  @IsString()
  @IsNotEmpty()
  amount: string;
}
