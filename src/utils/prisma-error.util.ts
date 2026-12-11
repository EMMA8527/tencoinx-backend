import { Prisma } from '@prisma/client';

/** A record that is a plain object, for reading untyped error metadata without casts. */
function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringArray(value: unknown): readonly string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value
    : null;
}

/**
 * The fields of the unique constraint a P2002 hit, or null when `error` is not a unique violation or names none.
 * With @prisma/adapter-pg (Prisma 7) the fields are at meta.driverAdapterError.cause.constraint.fields (checked against
 * Postgres 17); the classic engine puts them at meta.target. Both are read, so neither upgrade path silently turns a
 * known conflict into a 500. Pure, O(fields).
 *
 * Null also when a P2002 carries no readable fields (neither place filled in). By design, callers rethrow then, which
 * the HTTP filter answers as a generic 500: a conflict that cannot be named is never guessed to be a known 409.
 */
export function uniqueViolationFields(
  error: unknown,
): readonly string[] | null {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== 'P2002'
  ) {
    return null;
  }
  const meta = asObject(error.meta);
  const target = stringArray(meta?.target);
  if (target) return target;
  const cause = asObject(asObject(meta?.driverAdapterError)?.cause);
  return stringArray(asObject(cause?.constraint)?.fields);
}
