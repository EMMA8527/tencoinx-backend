import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { PASSWORD_MAX } from './password-policy';

export const lowerTrimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toLowerCase() : value;
export const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** A secret we made: never longer, so nothing big is ever hashed. */
export const SECRET_TOKEN = /^[A-Za-z0-9_-]{20,100}$/;

export class AdminLoginDto {
  @IsEmail()
  @MaxLength(254)
  @Transform(lowerTrimmed)
  email: string;

  @IsString()
  @MinLength(1)
  @MaxLength(PASSWORD_MAX)
  password: string;
}

export class AdminVerifyLoginDto {
  @Matches(SECRET_TOKEN)
  challenge: string;

  /** Six digits, or a recovery code. */
  @IsString()
  @MaxLength(40)
  @Transform(trimmed)
  code: string;
}

export class AdminStepUpDto {
  @Matches(/^[0-9]{6}$/, { message: 'code must be 6 digits' })
  @Transform(trimmed)
  code: string;
}

export class AdminEmailDto {
  @IsEmail()
  @MaxLength(254)
  @Transform(lowerTrimmed)
  email: string;
}

export class AdminLinkPasswordDto {
  @Matches(SECRET_TOKEN)
  token: string;

  @IsString()
  @MaxLength(PASSWORD_MAX)
  password: string;
}

export class AdminChangePasswordDto {
  @IsString()
  @MinLength(1)
  @MaxLength(PASSWORD_MAX)
  currentPassword: string;

  @IsString()
  @MaxLength(PASSWORD_MAX)
  newPassword: string;
}
