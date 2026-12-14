import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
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
import {
  IsE164Phone,
  toE164Digits,
} from '../../../common/decorators/e164-phone.decorator';
import { Match } from '../../../common/decorators/match.decorator';
import { IsNotReservedUsername } from '../../../common/decorators/username.decorator';
import { RESERVED_USERNAMES_AT_LEGACY_SIGNUP } from '../../../utils/username.util';
import {
  FitsFullNameWith,
  IsFullName,
  IsNamePart,
} from '../../../common/decorators/person-name.decorator';
import { normalizeOtpCodeInput } from 'src/utils/otp.util';
import { normalizeFullName } from 'src/utils/user-name.util';

/** D-013: refused when a sign-up names the customer both ways. */
export const SIGNUP_NAME_AMBIGUOUS =
  'Send either fullName or firstName and lastName, not both';

/**
 * An agreement version: 1 to 32 characters, starting with a letter or digit ("2026-12-01", "v1.2"). The database CHECK
 * platform_settings_agreement_versions_check holds the current versions to the same pattern.
 */
export const AGREEMENT_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,31}$/;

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
   * D-013: the customer's full name, as typed ("Emma Paul", "Muhammad S. Abubakar"). Normalised (normalizeFullName), then
   * held to isValidFullName: two or more words of letters, single hyphens or apostrophes between letters, a full stop only
   * after an initial, no digits or invisible characters, one script per word, at most 100 characters. Each refusal says
   * why in plain words (nameRefusalMessage). Required unless a legacy app sends firstName and lastName instead; sending
   * both forms is refused (SIGNUP_NAME_AMBIGUOUS). Every validation error in this API is a 422.
   */
  @ValidateIf(
    (dto: SignupDto) => dto.fullName !== undefined || !sentLegacyName(dto),
  )
  @IsString({ message: 'fullName is required' })
  @IsFullName()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeFullName(value) : value,
  )
  fullName?: string;

  /**
   * Legacy (apps before D-013): with lastName, instead of fullName. B28.1 F1: one or more name words (the full-name word
   * rule), and with lastName at most 100 characters as "first last".
   */
  @ValidateIf(sentLegacyName)
  @AbsentWith('fullName', { message: SIGNUP_NAME_AMBIGUOUS })
  @IsString({ message: 'firstName is required with lastName' })
  @IsNamePart('firstName')
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeFullName(value) : value,
  )
  firstName?: string;

  /** Legacy (apps before D-013): with firstName, instead of fullName. The same rule as firstName. */
  @ValidateIf(sentLegacyName)
  @AbsentWith('fullName', { message: SIGNUP_NAME_AMBIGUOUS })
  @IsString({ message: 'lastName is required with firstName' })
  @IsNamePart('lastName')
  @FitsFullNameWith('firstName')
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
  // B181, B28.2 N5: off until the CTO decides (a new 422 for shipped apps); RESERVED_USERNAMES_AT_LEGACY_SIGNUP.
  @IsNotReservedUsername({ enabled: RESERVED_USERNAMES_AT_LEGACY_SIGNUP })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  username?: string;

  /**
   * D-013, B28.1 F6: the Terms and Conditions version the customer accepted. Required with fullName; optional for legacy
   * sign-ups (shipped apps do not send it). When sent it must be the current version (GET /platform/settings
   * termsVersion), or the sign-up is a 422 asking the app to refresh; the server's current version is stored with the
   * time of sign-up.
   */
  @ValidateIf(
    (dto: SignupDto) =>
      dto.termsVersion !== undefined || dto.fullName !== undefined,
  )
  @IsString({ message: 'termsVersion is required with fullName' })
  @Matches(AGREEMENT_VERSION_PATTERN, {
    message:
      'termsVersion must be 1 to 32 letters, digits or . _ : + - and start with a letter or digit',
  })
  @Transform(trimmed)
  termsVersion?: string;

  /** D-013, B28.1 F6: the Privacy Policy version the customer accepted. The same rules as termsVersion. */
  @ValidateIf(
    (dto: SignupDto) =>
      dto.privacyVersion !== undefined || dto.fullName !== undefined,
  )
  @IsString({ message: 'privacyVersion is required with fullName' })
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

  /**
   * B166: an international number ("+2348031234567"; spaces allowed), stored as E.164 digits without the "+"
   * (e164Digits), which the unique index on users.phone compares.
   */
  @IsString()
  @IsE164Phone()
  @Transform(toE164Digits)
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

  @ApiPropertyOptional({
    description:
      'D-039: sign in to a restricted account for its support requests alone. Sent in both steps.',
  })
  @IsOptional()
  @IsBoolean()
  supportOnly?: boolean;
}

export class VerifySigninDto {
  @IsUUID(undefined, { message: 'userId must be a valid user id' })
  userId: string;

  @IsString()
  @Transform(({ value }) => normalizeOtpCodeInput(value))
  code: string;

  @ApiPropertyOptional({ description: 'As in the first step (D-039).' })
  @IsOptional()
  @IsBoolean()
  supportOnly?: boolean;
}

export class PinSigninDto {
  @IsUUID(undefined, { message: 'userId must be a valid user id' })
  userId: string;

  @IsString()
  @Matches(/^\d{4}$/, { message: 'pin must be exactly 4 digits' })
  pin: string;
}

export class UnlockDto {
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
