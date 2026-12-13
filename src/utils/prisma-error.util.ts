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

/** Postgres SQLSTATEs for a transaction the server rolled back so another could proceed: deadlock, serialization. */
const TRANSIENT_CONFLICT_SQLSTATES: ReadonlySet<string> = new Set([
  '40P01',
  '40001',
]);

/** How far the error's cause chain is followed: Prisma -> driverAdapterError -> cause is three links. */
const TRANSIENT_CONFLICT_MAX_DEPTH = 4;

/**
 * B28.3 R2: whether `error` is Postgres giving up on a transaction to break a deadlock (40P01) or a serialization
 * failure (40001). Every write the transaction made is rolled back, so the same request can simply be sent again.
 * Prisma 7 with @prisma/adapter-pg reports these as:
 * - P2034 (adapter kind TransactionWriteConflict, 40001);
 * - P2010 from a raw query, the SQLSTATE at meta.driverAdapterError.cause.originalCode;
 * - the adapter error itself from a model query (kind "postgres", no P-code), the SQLSTATE at cause.originalCode.
 * Each place is read, following meta.driverAdapterError and cause links. Pure, O(depth) with depth <= 4.
 */
export function isTransientTransactionConflict(error: unknown): boolean {
  let current: Record<string, unknown> | null = asObject(error);
  for (
    let depth = 0;
    current !== null && depth < TRANSIENT_CONFLICT_MAX_DEPTH;
    depth += 1
  ) {
    if (current.code === 'P2034') return true;
    for (const code of [current.originalCode, current.code]) {
      if (typeof code === 'string' && TRANSIENT_CONFLICT_SQLSTATES.has(code)) {
        return true;
      }
    }
    current =
      asObject(asObject(current.meta)?.driverAdapterError) ??
      asObject(current.cause);
  }
  return false;
}
