import {
  SupportTicketCategory,
  SupportTicketPriority,
  SupportTicketStatus,
  TransactionKind,
} from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { MAX_MESSAGE } from '../../support/support-rules';
import { trimmed } from '../auth/admin-auth.dto';
import type { AssigneeFilter } from '../shared/assignees';
import {
  AdminPageDto,
  AdminReasonDto,
  emptyIsNone,
  lowerCaseId,
} from '../shared/list.dto';

export const ASSIGNEE =
  /^(me|none|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

/** Its own cursor: the queue is in an order of its own (admin-support.service.ts). */
export class AdminTicketsQueryDto extends AdminPageDto {
  @IsOptional()
  @IsEnum(SupportTicketStatus)
  @Transform(emptyIsNone)
  status?: SupportTicketStatus;

  @IsOptional()
  @IsEnum(SupportTicketPriority)
  @Transform(emptyIsNone)
  priority?: SupportTicketPriority;

  @IsOptional()
  @IsEnum(SupportTicketCategory)
  @Transform(emptyIsNone)
  category?: SupportTicketCategory;

  @IsOptional()
  @Matches(ASSIGNEE, { message: 'assignee must be me, none or an admin id' })
  @Transform(emptyIsNone)
  assignee?: AssigneeFilter;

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
  @IsString()
  @MaxLength(120)
  @Transform(emptyIsNone)
  search?: string;
}

/** The messages before this one, for a conversation longer than a page. */
export class AdminTicketQueryDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1_000_000_000)
  @Type(() => Number)
  before?: number;
}

export class TicketReplyDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_MESSAGE)
  @Transform(trimmed)
  message: string;
}

export class StaffNoteDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_MESSAGE)
  @Transform(trimmed)
  note: string;
}

export class AssignDto {
  /** Null: nobody. */
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  @Transform(lowerCaseId)
  adminId: string | null;

  /** Who had it when the page was opened. Sent, it makes the second of two people who take it at once a 409. */
  @IsOptional()
  @IsUUID()
  @Transform(lowerCaseId)
  currentAdminId?: string | null;
}

export class UpdateTicketDto extends AdminReasonDto {
  @IsOptional()
  @IsEnum(SupportTicketPriority)
  priority?: SupportTicketPriority;

  @IsOptional()
  @IsEnum(SupportTicketCategory)
  category?: SupportTicketCategory;
}

export class ResolveTicketDto {
  /** `messageCount` as the page showed it. Sent, a message the page has not shown makes this a 409. */
  @IsOptional()
  @IsInt()
  @Min(1)
  messageCount?: number;
}
