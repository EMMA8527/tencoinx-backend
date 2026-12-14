import { Transform } from 'class-transformer';
import {
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { AdminProposalStatus } from '@prisma/client';
import { trimmed } from '../auth/admin-auth.dto';
import { AdminPageDto, emptyIsNone } from '../shared/list.dto';
import { PROPOSAL_KIND_KEYS, type ProposalKind } from './proposal-kinds';

export class AdminProposalsQueryDto extends AdminPageDto {
  @IsOptional()
  @IsIn(Object.values(AdminProposalStatus))
  @Transform(emptyIsNone)
  status?: AdminProposalStatus;

  @IsOptional()
  @IsIn(PROPOSAL_KIND_KEYS)
  @Transform(emptyIsNone)
  kind?: ProposalKind;

  /** "true": only mine; "false": only other people's. */
  @IsOptional()
  @IsIn(['true', 'false'])
  @Transform(emptyIsNone)
  mine?: 'true' | 'false';
}

export class ApproveProposalDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Transform(emptyIsNone)
  note?: string;
}

/** Whoever proposed it has to know why not. */
export class RefuseProposalDto {
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  @Transform(trimmed)
  note: string;
}
