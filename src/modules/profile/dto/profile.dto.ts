import {
  IsBoolean,
  IsIn,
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

/** Trimmed and single-spaced; anything but text is left for @IsString to refuse. */
const singleSpaced = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value;

/** Has a letter or a digit, so "--" (what sign-up stores for a missing state) and "," are no place. No control characters. */
const PLACE = /^(?=.*[\p{L}\p{N}])[^\p{C}]+$/u;

/** YC4: PUT /profile/address. The country is the account's and is not sent. */
export class DeclareAddressDto {
  @IsString({ message: 'address is required' })
  @MinLength(5, { message: 'address is too short' })
  @MaxLength(200)
  @Matches(PLACE, { message: 'address must be a street address' })
  @Transform(singleSpaced)
  address: string;

  @IsString({ message: 'city is required' })
  @MaxLength(80)
  @Matches(PLACE, { message: 'city is required' })
  @Transform(singleSpaced)
  city: string;

  @IsString({ message: 'state is required' })
  @MaxLength(80)
  @Matches(PLACE, { message: 'state is required' })
  @Transform(singleSpaced)
  state: string;
}

const PUSH_TOKEN_TYPES = ['FCM', 'APNS'] as const;
type PushTokenType = (typeof PUSH_TOKEN_TYPES)[number];

export class UpdatePushNotificationTokenDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  token: string;

  /** Whose token it is (D-030). Absent, as in older apps: FCM. An APNS one is exchanged for an FCM one before it is saved. */
  @IsOptional()
  @IsIn(PUSH_TOKEN_TYPES)
  tokenType?: PushTokenType;

  /** True for an iPhone development build, whose tokens come from Apple's sandbox. Read only with tokenType APNS. */
  @IsOptional()
  @IsBoolean()
  apnsSandbox?: boolean;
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
