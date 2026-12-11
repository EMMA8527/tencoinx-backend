import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import {
  IsE164Phone,
  toE164Digits,
} from '../../../common/decorators/e164-phone.decorator';

export class RequestPhoneNumberOTPDto {
  /**
   * B166: an international number, with or without the "+", spaces allowed; turned into the stored form (E.164 digits,
   * e164Digits), the form the verified-phone index on users.phone compares (B28.2 N2).
   */
  @IsString()
  @IsNotEmpty()
  @IsE164Phone(
    'phoneNumber must contain 7 to 15 digits, including its country code',
  )
  @Transform(toE164Digits)
  phoneNumber: string;
}

export class VerifyPhoneNumberOTPDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(4)
  @MaxLength(8)
  code: string;
}

export class AddPayoutAccountDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  bankCode: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  bankName: string;

  @IsString()
  @Matches(/^\d{10}$/, {
    message: 'accountNumber must be exactly 10 digits',
  })
  accountNumber: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  accountName: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  currency: string;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

export class AddMobileMoneyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  network: string;

  @IsString()
  @Matches(/^\d{1,14}$/, {
    message: 'phoneNumber must contain only digits, up to 14 characters',
  })
  phoneNumber: string;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

export class UpdatePushNotificationTokenDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  token: string;
}

export class UpdateNotificationSettingsDto {
  @IsOptional()
  @IsBoolean()
  pushNotificationEnable?: boolean;

  @IsOptional()
  @IsBoolean()
  emailNotificationEnable?: boolean;

  @IsOptional()
  @IsBoolean()
  transactionNotificationEnable?: boolean;

  @IsOptional()
  @IsBoolean()
  loginNotificationEnable?: boolean;
}
