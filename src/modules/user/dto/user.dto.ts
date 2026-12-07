import {
  Equals,
  IsBoolean,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Match } from '../../../common/decorators/match.decorator';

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
