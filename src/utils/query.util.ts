/**
 * Case-insensitive exact match.
 *
 * On Postgres, Prisma turns `{ equals, mode: 'insensitive' }` into ILIKE, where "_" and "%" are wildcards: looking up the
 * username "john_doe" would also match "johnxdoe", and "%" would match everyone. Always use this for user input.
 */
export function equalsIgnoreCase(value: string) {
  return {
    equals: escapeLikePattern(value),
    mode: 'insensitive' as const,
  };
}

/**
 * Case-insensitive substring match for search boxes. Prisma passes `contains` to LIKE without escaping, so a search for
 * "%" would match every row and "_" any character.
 */
export function containsIgnoreCase(value: string) {
  return {
    contains: escapeLikePattern(value),
    mode: 'insensitive' as const,
  };
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}
