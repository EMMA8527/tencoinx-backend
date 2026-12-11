import { ApiProperty } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsNumber,
  IsString,
  IsOptional,
  IsIn,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';

export class BuyCryptoDto {
  @ApiProperty({
    description: 'One per buy; the same key again replays the first answer.',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  idempotencyKey: string;

  /**
   * The fiat amount, in the wallet currency, as a JSON number (shipped apps send one). Safe as a number at this boundary:
   * class-validator refuses NaN and Infinity, and the service turns it into a Decimal once (tradeAmount, via
   * parseDecimal, which reads the number's shortest round-trip text, so 5000.1 is exactly 5000.1), then refuses anything
   * not greater than zero, with more than 2 decimal places, or outside cryptoBuyMin..cryptoBuyMax. A value a client
   * computed with float noise (300.00000000000006) is refused, never rounded. It is never used as a float afterwards.
   */
  @ApiProperty()
  @IsNumber()
  @IsNotEmpty()
  amount: number;

  @ApiProperty({ example: 'USDT' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  token: string;

  @ApiProperty({
    description:
      "The network's OpenXSwitch slug (preferred) or a name only one network answers to.",
    example: 'tron',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  network: string;

  /**
   * B97 (D-014): kept only so an old client that sends it is not refused as an unknown field. A buy is always delivered
   * to the caller's own wallet on `network`, found on the server; this field never chooses the destination.
   */
  @ApiProperty({
    required: false,
    deprecated: true,
    description:
      "Deprecated; leave it out. A buy is always delivered to the caller's own TenCoinX wallet on the selected network. " +
      "If sent, it must be that wallet's address; any other address is refused (400). To send crypto elsewhere, withdraw it.",
  })
  @IsString()
  @IsOptional()
  @MaxLength(256)
  walletAddress?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  pin: string;
}

/**
 * B26 (D-011): sell crypto for a bank payout through Quidax. The crypto amount is what Quidax receives; the network fee
 * is added on top and held with it. Quidax pays the payout account directly; the fiat wallet is never credited.
 */
export class SellCryptoDto {
  @ApiProperty({
    description: 'One per sale; the same key again replays the first answer.',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  idempotencyKey: string;

  @ApiProperty({
    description:
      'The crypto amount Quidax receives. The network fee is added to what leaves the wallet.',
  })
  @IsNumber()
  @IsNotEmpty()
  amount: number;

  @ApiProperty({ example: 'USDT' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  token: string;

  @ApiProperty({
    description:
      "The network's OpenXSwitch slug (preferred) or a name only one network answers to.",
    example: 'tron',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  network: string;

  @ApiProperty({
    required: false,
    description:
      'Ignored: Quidax documents no refund address; a refund returns to the sending wallet.',
  })
  @IsString()
  @IsOptional()
  refundAddress?: string;

  @ApiProperty({
    required: false,
    description:
      "B26 (additive): the payout account to pay. Must be the caller's own active, verified bank account in the wallet currency, in the caller's verified name. Defaults to the default account.",
  })
  @IsUUID()
  @IsOptional()
  payoutAccountId?: string;

  @ApiProperty({
    required: false,
    type: String,
    example: '15715.27',
    description:
      'B26.1 (additive): price protection. The least the bank payout may be, in the wallet currency, as a plain ' +
      'decimal string with at most 2 places. Quidax prices the order when the sale is placed; if it would pay less ' +
      'than this, the sale is refused (409) before any crypto is held or sent. Send the `minFiatAmount` of the sell ' +
      'quote the customer saw (GET /crypto/trade-quote), which is its indicative payout less `priceTolerancePercent`.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{1,20}(?:\.\d{1,2})?$/, {
    message:
      'minFiatAmount must be a plain decimal string with at most 2 decimal places',
  })
  minFiatAmount?: string;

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
