import {
  IsEmail,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  IsUUID,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { Match } from '../../../common/decorators/match.decorator';
import { normalizeOtpCodeInput } from 'src/utils/otp.util';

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

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  firstName: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  lastName: string;

  @IsString()
  @MinLength(3)
  @MaxLength(20)
  @Matches(/^[a-zA-Z0-9_]+$/, {
    message: 'username can only contain letters, numbers, and underscores',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  username: string;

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
