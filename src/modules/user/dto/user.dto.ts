import {
  Equals,
  IsBoolean,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { Match } from '../../../common/decorators/match.decorator';
import { IsFullName } from '../../../common/decorators/person-name.decorator';
import { normalizeFullName } from '../../../utils/user-name.util';
import {
  isReservedUsername,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  USERNAME_PATTERN,
} from '../../../utils/username.util';
import { registerDecorator } from 'class-validator';

/** D-019: the refusal for a username with a reserved word in it (RESERVED_USERNAME_WORDS). */
export const USERNAME_RESERVED =
  'This username is reserved. Please choose another one.';

/** D-019: a username without a reserved word (isReservedUsername); non-strings are left to IsString. O(length). */
function IsNotReservedUsername() {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'isNotReservedUsername',
      target: object.constructor,
      propertyName,
      options: { message: USERNAME_RESERVED },
      validator: {
        validate: (value: unknown) =>
          typeof value !== 'string' || !isReservedUsername(value),
      },
    });
  };
}

/** D-019: PATCH /user/me/name. The sign-up full-name rule, exactly (IsFullName after normalizeFullName). */
export class UpdateFullNameDto {
  @IsString({ message: 'fullName is required' })
  @IsFullName()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeFullName(value) : value,
  )
  fullName: string;
}

/** D-019: PATCH /user/me/username. The legacy sign-up rule (3 to 20 of [a-zA-Z0-9_], stored lower case), no reserved word. */
export class ChangeUsernameDto {
  @IsString({ message: 'username is required' })
  @MinLength(USERNAME_MIN_LENGTH)
  @MaxLength(USERNAME_MAX_LENGTH)
  @Matches(USERNAME_PATTERN, {
    message: 'username can only contain letters, numbers, and underscores',
  })
  @IsNotReservedUsername()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  username: string;
}

export class ChangePasswordDto {
  @IsString()
  @MinLength(1)
  currentPassword: string;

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

export class DeleteAccountDto {
  @IsString()
  @MinLength(1)
  currentPassword: string;

  @IsBoolean()
  @Equals(true, {
    message: 'you must confirm that you want to delete your account',
  })
  confirmDelete: boolean;
}

export class ChangePinDto {
  @IsString()
  @Matches(/^\d{4}$/, { message: 'pin must be exactly 4 digits' })
  currentPin: string;

  @IsString()
  @Matches(/^\d{4}$/, { message: 'pin must be exactly 4 digits' })
  newPin: string;

  @IsString()
  @Match('newPin', { message: 'pins do not match' })
  confirmNewPin: string;
}

export class LogoutDeviceDto {
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  deviceId: string;
}
