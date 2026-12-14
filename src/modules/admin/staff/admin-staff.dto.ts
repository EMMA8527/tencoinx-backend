import { AdminStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';
import { lowerTrimmed } from '../auth/admin-auth.dto';
import { AdminPageDto, emptyIsNone } from '../shared/list.dto';

export class AdminStaffQueryDto extends AdminPageDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(emptyIsNone)
  search?: string;

  @IsOptional()
  @IsEnum(AdminStatus)
  @Transform(emptyIsNone)
  status?: AdminStatus;

  @IsOptional()
  @IsUUID()
  @Transform(emptyIsNone)
  roleId?: string;
}

export class InviteStaffDto {
  @IsEmail()
  @MaxLength(254)
  @Transform(lowerTrimmed)
  email: string;

  @IsString()
  @MinLength(2)
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value,
  )
  name: string;

  @IsUUID()
  roleId: string;
}

export class ChangeStaffRoleDto {
  @IsUUID()
  roleId: string;
}
