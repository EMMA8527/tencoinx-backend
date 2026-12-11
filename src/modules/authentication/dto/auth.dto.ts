import {
  IsEmail,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  IsUUID,
  ValidateIf,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { AbsentWith } from '../../../common/decorators/absent-with.decorator';
import { Match } from '../../../common/decorators/match.decorator';
import { normalizeOtpCodeInput } from 'src/utils/otp.util';
import {
  FULL_NAME_MAX_LENGTH,
  FULL_NAME_MIN_LENGTH,
  FULL_NAME_PATTERN,
  normalizeFullName,
} from 'src/utils/user-name.util';

/** D-013: refused when a sign-up names the customer both ways. */
export const SIGNUP_NAME_AMBIGUOUS =
  'Send either fullName or firstName and lastName, not both';

/** An accepted agreement version: 1 to 32 characters, starting with a letter or digit ("2026-12-01", "v1.2"). */
const AGREEMENT_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,31}$/;

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Whether a legacy (firstName/lastName) name was sent at all, whatever its values. */
const sentLegacyName = (dto: SignupDto) =>
  dto.firstName !== undefined || dto.lastName !== undefined;

export class SignupDto {
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  country_id: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(32)
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  invitationCode?: string;

  /**
   * D-013: the customer's full name, as typed ("Emma Paul"). Two or more words of letters, single hyphens or apostrophes
   * inside a word allowed, no digits; 2 to 100 characters after trimming and collapsing spaces. Required unless a legacy
   * app sends firstName and lastName instead; sending both forms is refused (SIGNUP_NAME_AMBIGUOUS, a validation error,
   * which this API answers 422).
   */
  @ValidateIf(
    (dto: SignupDto) => dto.fullName !== undefined || !sentLegacyName(dto),
  )
  @IsString({ message: 'fullName is required' })
  @MinLength(FULL_NAME_MIN_LENGTH)
  @MaxLength(FULL_NAME_MAX_LENGTH)
  @Matches(FULL_NAME_PATTERN, {
    message:
      'fullName must be at least two words of letters (hyphens and apostrophes allowed, no digits)',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeFullName(value) : value,
  )
  fullName?: string;

  /** Legacy (apps before D-013): with lastName, instead of fullName. */
  @ValidateIf(sentLegacyName)
  @AbsentWith('fullName', { message: SIGNUP_NAME_AMBIGUOUS })
  @IsString({ message: 'firstName is required with lastName' })
  @MinLength(1, { message: 'firstName must not be blank' })
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeFullName(value) : value,
  )
  firstName?: string;

  /** Legacy (apps before D-013): with firstName, instead of fullName. */
  @ValidateIf(sentLegacyName)
  @AbsentWith('fullName', { message: SIGNUP_NAME_AMBIGUOUS })
  @IsString({ message: 'lastName is required with firstName' })
  @MinLength(1, { message: 'lastName must not be blank' })
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeFullName(value) : value,
  )
  lastName?: string;

  /**
   * Optional since D-013: the server generates one from the name when absent. Apps that still choose one keep the old
   * rule (3 to 20 letters, digits or underscores, stored lower case) and get a 409 when it is taken.
   */
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(20)
  @Matches(/^[a-zA-Z0-9_]+$/, {
    message: 'username can only contain letters, numbers, and underscores',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  username?: string;

  /** D-013: the Terms and Conditions version the customer accepted, stored with the time of sign-up. */
  @IsOptional()
  @IsString()
  @Matches(AGREEMENT_VERSION_PATTERN, {
    message:
      'termsVersion must be 1 to 32 letters, digits or . _ : + - and start with a letter or digit',
  })
  @Transform(trimmed)
  termsVersion?: string;

  /** D-013: the Privacy Policy version the customer accepted, stored with the time of sign-up. */
  @IsOptional()
  @IsString()
  @Matches(AGREEMENT_VERSION_PATTERN, {
    message:
      'privacyVersion must be 1 to 32 letters, digits or . _ : + - and start with a letter or digit',
  })
  @Transform(trimmed)
  privacyVersion?: string;

  @IsEmail()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  email: string;

  @IsString()
  @MinLength(7)
  @MaxLength(20)
  @Matches(/^\+?[0-9]{7,20}$/, {
    message: 'phone number must be 7 to 20 digits',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.replace(/\s+/g, '') : value,
  )
  phone: string;

  @IsString()
  @MinLength(8)
  @MaxLength(72)
  @Matches(/^(?=.*[A-Za-z])(?=.*\d).+$/, {
    message: 'password must include at least one letter and one number',
  })
  password: string;

  @IsString()
  @Match('password', { message: 'passwords do not match' })
  confirmPassword: string;

  @IsString()
  @Matches(/^\d{4}$/, { message: 'pin must be exactly 4 digits' })
  pin: string;

  @IsString()
  @Match('pin', { message: 'pins do not match' })
  confirmPin: string;
}

export class SigninDto {
  @IsEmail()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  email: string;

  @IsString()
  @MinLength(1)
  password: string;
}

export class VerifySigninDto {
  @IsUUID(undefined, { message: 'userId must be a valid user id' })
  userId: string;

  @IsString()
  @Transform(({ value }) => normalizeOtpCodeInput(value))
  code: string;
}

export class PinSigninDto {
  @IsUUID(undefined, { message: 'userId must be a valid user id' })
  userId: string;

  @IsString()
  @Matches(/^\d{4}$/, { message: 'pin must be exactly 4 digits' })
  pin: string;
}

export class ForgotPasswordDto {
  @IsEmail()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  email: string;
}

export class ResetPasswordDto {
  @IsEmail()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  email: string;

  @IsString()
  @Transform(({ value }) => normalizeOtpCodeInput(value))
  code: string;

  @IsString()
  @MinLength(8)
  @MaxLength(72)
  @Matches(/^(?=.*[A-Za-z])(?=.*\d).+$/, {
    message: 'password must include at least one letter and one number',
  })
  newPassword: string;

  @IsString()
  @Match('newPassword', { message: 'passwords do not match' })
  confirmNewPassword: string;
}

export class ForgotPinDto {
  @IsEmail()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  email: string;
}

export class ResetPinDto {
  @IsEmail()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  email: string;

  @IsString()
  @Transform(({ value }) => normalizeOtpCodeInput(value))
  code: string;

  @IsString()
  @Matches(/^\d{4}$/, { message: 'pin must be exactly 4 digits' })
  pin: string;

  @IsString()
  @Match('pin', { message: 'pins do not match' })
  confirmPin: string;
}
