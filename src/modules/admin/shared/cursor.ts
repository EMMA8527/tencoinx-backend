import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export const PAGE_DEFAULT = 25;
export const PAGE_MAX = 100;

/** Where a page ended: the last row's time, to the microsecond Postgres keeps, and its id. */
export type Cursor = { readonly at: string; readonly id: string };

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * A Date would lose the microseconds, and the rows between the cut-off time and the real one with them: skipped or shown
 * twice. So the time travels as text, as cursorTime wrote it.
 */
export function encodeCursor({ at, id }: Cursor): string {
  return Buffer.from(`${at}|${id}`).toString('base64url');
}

/** Null: from the start. A cursor that is not one of ours is a 400. */
export function decodeCursor(text: string | undefined): Cursor | null {
  if (text === undefined) return null;
  const [at, id, ...rest] = Buffer.from(text, 'base64url')
    .toString('utf8')
    .split('|');
  if (
    rest.length > 0 ||
    !TIME.test(at) ||
    Number.isNaN(Date.parse(at)) ||
    !UUID.test(id ?? '')
  ) {
    throw new BadRequestException('cursor is not valid');
  }
  return { at, id };
}

/** SELECT this AS "at" beside the id. `column` is written by us, never by a caller. */
export const cursorTime = (column: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Rows after the cursor, newest first, ties by id downwards: a row comparison, so an index on (time, id) serves it. */
export const afterCursor = (
  cursor: Cursor | null,
  time: Prisma.Sql,
  id: Prisma.Sql,
): Prisma.Sql =>
  cursor === null
    ? Prisma.sql`TRUE`
    : Prisma.sql`(${time}, ${id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`;

/** The same for a queue, oldest first: the longest wait is at the top. */
export const afterCursorOldestFirst = (
  cursor: Cursor | null,
  time: Prisma.Sql,
  id: Prisma.Sql,
): Prisma.Sql =>
  cursor === null
    ? Prisma.sql`TRUE`
    : Prisma.sql`(${time}, ${id}) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)`;

/** The order of most lists: newest first; equal times by id, as Postgres compares uuids (their bytes, so their text). */
export function newestFirst(a: Cursor, b: Cursor): number {
  if (a.at !== b.at) return a.at < b.at ? 1 : -1;
  if (a.id !== b.id) return a.id < b.id ? 1 : -1;
  return 0;
}

/** A page from one row more than asked for, which says whether there is another. */
export function pageOf<T extends Cursor>(
  rows: readonly T[],
  limit: number,
): { rows: T[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: page,
    nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
  };
}

/**
 * The first `limit` rows of several lists that are each in order already, in one order. Each list must hold its own first
 * `limit` rows, so the answer is exact whatever the mix. O(n log n) for n = lists * limit, at most a few hundred.
 */
export function mergeNewestFirst<T extends Cursor>(
  lists: readonly (readonly T[])[],
  limit: number,
): T[] {
  return lists.flat().sort(newestFirst).slice(0, limit);
}

/** The same for lists that are oldest first. */
export function mergeOldestFirst<T extends Cursor>(
  lists: readonly (readonly T[])[],
  limit: number,
): T[] {
  return lists
    .flat()
    .sort((a, b) => newestFirst(b, a))
    .slice(0, limit);
}

/** The records for `rows`, in their order. O(n). */
export function inOrderOf<T extends { id: string }>(
  rows: readonly { id: string }[],
  records: readonly T[],
): T[] {
  const byId = new Map(records.map((record) => [record.id, record]));
  return rows.flatMap(({ id }) => byId.get(id) ?? []);
}
