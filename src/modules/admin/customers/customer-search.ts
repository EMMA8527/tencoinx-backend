import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { e164Digits } from '../../../utils/phone.util';
import { anywhere } from '../shared/list.dto';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** pg_trgm cannot use its index for less: a search for "a" would read every customer. */
const MIN_PART = 3;

/**
 * Who `text` points at exactly: an id, our customer number, an email or a phone number. Emails and phones match only whole.
 * A search by part of one would let an admin without customers:view_private rebuild, letter by letter, what the list masks.
 * Each condition has its own unique or plain index.
 */
export function exactCustomer(text: string): Prisma.Sql[] {
  const phone = /^[+\d\s()-]{7,25}$/.test(text) ? e164Digits(text) : null;
  return [
    Prisma.sql`u.uid = ${text}`,
    ...(UUID.test(text) ? [Prisma.sql`u.id = ${text}::uuid`] : []),
    ...(text.includes('@')
      ? [Prisma.sql`u.email = ${text.toLowerCase()}`]
      : []),
    ...(phone ? [Prisma.sql`u.phone = ${phone}`] : []),
  ];
}

/** The customer list's search: the above, or text anywhere in the name or username. */
export function customerSearch(text: string): Prisma.Sql {
  const exact = exactCustomer(text);
  if (text.length < MIN_PART && exact.length === 1) {
    throw new BadRequestException([
      `search needs at least ${MIN_PART} characters`,
    ]);
  }
  const part = anywhere(text);
  return Prisma.sql`(${Prisma.join(
    [
      ...exact,
      Prisma.sql`u.full_name ILIKE ${part}`,
      Prisma.sql`u.username ILIKE ${part}`,
    ],
    ' OR ',
  )})`;
}
