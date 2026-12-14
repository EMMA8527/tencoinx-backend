import { Get, Query } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import {
  CurrentAdmin,
  RequirePermission,
  type SignedInContext,
} from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import { AdminDatedPageDto, emptyIsNone } from '../shared/list.dto';
import { AdminAuditReader } from './admin-audit.reader';

export class AdminAuditQueryDto extends AdminDatedPageDto {
  @IsOptional()
  @IsUUID()
  @Transform(emptyIsNone)
  adminId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  @Transform(emptyIsNone)
  action?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  @Transform(emptyIsNone)
  resource?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(emptyIsNone)
  resourceId?: string;

  @IsOptional()
  @IsIn(['success', 'failure', 'denied'])
  @Transform(emptyIsNone)
  result?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(emptyIsNone)
  search?: string;
}

@AdminController('audit-logs')
export class AdminAuditController {
  constructor(private readonly reader: AdminAuditReader) {}

  @Get()
  @RequirePermission('audit:view')
  list(
    @Query() query: AdminAuditQueryDto,
    @CurrentAdmin() { actor }: SignedInContext,
  ) {
    return this.reader.list(actor.permissions, query);
  }
}
