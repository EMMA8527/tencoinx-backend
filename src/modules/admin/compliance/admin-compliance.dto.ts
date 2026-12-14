import {
  ComplianceCaseOutcome,
  ComplianceCaseSeverity,
  ComplianceCaseSource,
  ComplianceCaseStatus,
  ComplianceCaseType,
  ComplianceLinkKind,
  TransactionKind,
} from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { trimmed } from '../auth/admin-auth.dto';
import type { AssigneeFilter } from '../shared/assignees';
import {
  AdminPageDto,
  AdminReasonDto,
  emptyIsNone,
  lowerCaseId,
} from '../shared/list.dto';
import { ASSIGNEE } from '../support/admin-support.dto';

const ISO = { strict: true, strictSeparator: true } as const;
const MAX_LINKS = 20;

export class AdminCasesQueryDto extends AdminPageDto {
  @IsOptional()
  @IsEnum(ComplianceCaseType)
  @Transform(emptyIsNone)
  type?: ComplianceCaseType;

  @IsOptional()
  @IsEnum(ComplianceCaseSeverity)
  @Transform(emptyIsNone)
  severity?: ComplianceCaseSeverity;

  @IsOptional()
  @IsEnum(ComplianceCaseStatus)
  @Transform(emptyIsNone)
  status?: ComplianceCaseStatus;

  @IsOptional()
  @Matches(ASSIGNEE, { message: 'assignee must be me, none or an admin id' })
  @Transform(emptyIsNone)
  assignee?: AssigneeFilter;

  /** "true": past their date and not closed. "false": the others. */
  @IsOptional()
  @IsIn(['true', 'false'])
  @Transform(emptyIsNone)
  overdue?: 'true' | 'false';

  @IsOptional()
  @IsUUID()
  @Transform(emptyIsNone)
  customerId?: string;

  @IsOptional()
  @IsEnum(TransactionKind)
  @Transform(emptyIsNone)
  transactionKind?: TransactionKind;

  @IsOptional()
  @IsUUID()
  @Transform(emptyIsNone)
  transactionId?: string;

  @IsOptional()
  @IsUUID()
  @Transform(emptyIsNone)
  ticketId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Transform(emptyIsNone)
  search?: string;
}

export class CaseLinkDto {
  @IsEnum(ComplianceLinkKind)
  kind: ComplianceLinkKind;

  /** A transaction, a ticket, a case, or the customer whose identity check it is. */
  @IsUUID()
  @Transform(lowerCaseId)
  id: string;

  /** With TRANSACTION, and only then. */
  @ValidateIf(
    ({ kind, transactionKind }: CaseLinkDto) =>
      kind === ComplianceLinkKind.TRANSACTION || transactionKind != null,
  )
  @IsEnum(TransactionKind)
  transactionKind?: TransactionKind | null;
}

export class OpenCaseDto {
  @IsEnum(ComplianceCaseType)
  type: ComplianceCaseType;

  @IsEnum(ComplianceCaseSeverity)
  severity: ComplianceCaseSeverity;

  /** Where it came from. SUPPORT is what a referred ticket gets. */
  @IsIn([
    ComplianceCaseSource.MANUAL,
    ComplianceCaseSource.REGULATOR,
    ComplianceCaseSource.IDENTITY_CHECK,
  ])
  source: ComplianceCaseSource = ComplianceCaseSource.MANUAL;

  @IsString()
  @MinLength(3)
  @MaxLength(160)
  @Transform(trimmed)
  title: string;

  @IsString()
  @MinLength(3)
  @MaxLength(8000)
  @Transform(trimmed)
  details: string;

  @IsOptional()
  @IsUUID()
  customerId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LINKS)
  @ValidateNested({ each: true })
  @Type(() => CaseLinkDto)
  links?: CaseLinkDto[];

  @IsOptional()
  @IsISO8601(ISO)
  @MaxLength(40)
  dueAt?: string | null;
}

export class UpdateCaseDto extends AdminReasonDto {
  /** Closing has its own call. */
  @IsOptional()
  @IsIn([
    ComplianceCaseStatus.OPEN,
    ComplianceCaseStatus.IN_REVIEW,
    ComplianceCaseStatus.AWAITING_INFO,
  ])
  status?: ComplianceCaseStatus;

  @IsOptional()
  @IsEnum(ComplianceCaseSeverity)
  severity?: ComplianceCaseSeverity;

  @IsOptional()
  @IsEnum(ComplianceCaseType)
  type?: ComplianceCaseType;

  /** Null clears it; left out, it stays. */
  @IsOptional()
  @IsISO8601(ISO)
  @MaxLength(40)
  dueAt?: string | null;
}

export class ReportCaseDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  @Transform(trimmed)
  authority: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  @Transform(trimmed)
  reference: string;

  @IsISO8601(ISO)
  @MaxLength(40)
  reportedAt: string;
}

export class CloseCaseDto extends AdminReasonDto {
  @IsEnum(ComplianceCaseOutcome)
  outcome: ComplianceCaseOutcome;
}
