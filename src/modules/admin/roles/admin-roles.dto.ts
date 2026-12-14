import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { PERMISSION_KEYS, type Permission } from '../access/permissions';
import { trimmed } from '../auth/admin-auth.dto';

const singleSpaced = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value;

export class CreateRoleDto {
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  @Transform(singleSpaced)
  name: string;

  @IsString()
  @MaxLength(300)
  @Transform(trimmed)
  description: string;

  /** Never "*": that is the Super Admin system role's alone. */
  @IsArray()
  @ArrayMaxSize(PERMISSION_KEYS.length)
  @ArrayUnique()
  @IsIn(PERMISSION_KEYS, { each: true })
  permissions: Permission[];
}

export class UpdateRoleDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  @Transform(singleSpaced)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Transform(trimmed)
  description?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(PERMISSION_KEYS.length)
  @ArrayUnique()
  @IsIn(PERMISSION_KEYS, { each: true })
  permissions?: Permission[];

  /** As GET /roles gave it: the change is refused when somebody else changed the role since. */
  @IsISO8601({ strict: true, strictSeparator: true })
  updatedAt: string;
}
