import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { trimmed } from '../auth/admin-auth.dto';
import { PAGE_DEFAULT, PAGE_MAX } from './cursor';

/** An empty filter in the address bar is no filter. */
export const emptyIsNone = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;

/** An id in a body, in the one spelling we store: see IdPipe. */
export const lowerCaseId = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.toLowerCase() : value;

export class AdminPageDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  @Transform(emptyIsNone)
  cursor?: string;

  @IsInt()
  @Min(1)
  @Max(PAGE_MAX)
  @Type(() => Number)
  limit: number = PAGE_DEFAULT;
}

const ISO = { strict: true, strictSeparator: true } as const;

/** `from` is included; `to` is not, but a bare date ("2026-12-14") includes that whole day. Days are UTC. */
export class AdminDatedPageDto extends AdminPageDto {
  @IsOptional()
  @IsISO8601(ISO)
  @MaxLength(40)
  @Transform(emptyIsNone)
  from?: string;

  @IsOptional()
  @IsISO8601(ISO)
  @MaxLength(40)
  @Transform(emptyIsNone)
  to?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ZONED = /T.*(Z|[+-]\d{2}:?\d{2})$/;

/** A bare date or a time with its zone. A time without one would be read in this server's zone. */
export function readTime(text: string, name: string): Date {
  const date = new Date(text);
  const year = date.getUTCFullYear();
  if (
    !(BARE_DATE.test(text) || ZONED.test(text)) ||
    !(year >= 2000 && year < 2200)
  ) {
    throw new BadRequestException([
      `${name} must be a date, or a time with its zone`,
    ]);
  }
  return date;
}

export function readPeriod({ from, to }: { from?: string; to?: string }): {
  from: Date | null;
  before: Date | null;
} {
  const start = from === undefined ? null : readTime(from, 'from');
  const end = to === undefined ? null : readTime(to, 'to');
  const before =
    end && to && BARE_DATE.test(to) ? new Date(end.getTime() + DAY_MS) : end;
  if (start && before && start >= before) {
    throw new BadRequestException(['from must be before to']);
  }
  return { from: start, before };
}

export const within = (
  column: Prisma.Sql,
  { from, before }: { from: Date | null; before: Date | null },
): Prisma.Sql[] => [
  ...(from ? [Prisma.sql`${column} >= ${from}`] : []),
  ...(before ? [Prisma.sql`${column} < ${before}`] : []),
];

export const allOf = (conditions: readonly Prisma.Sql[]): Prisma.Sql =>
  conditions.length === 0
    ? Prisma.sql`TRUE`
    : Prisma.join([...conditions], ' AND ');

/** Text anywhere in a column, with what the admin typed taken literally. For ILIKE. */
export const anywhere = (text: string): string =>
  `%${text.replace(/[\\%_]/g, '\\$&')}%`;

/** Why, in the admin's own words, for what is done to somebody. */
export class AdminReasonDto {
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  @Transform(trimmed)
  reason: string;
}
