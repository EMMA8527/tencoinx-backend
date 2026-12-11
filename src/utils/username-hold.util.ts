import type { Prisma } from '@prisma/client';

/**
 * B28.2 N5: released usernames are held back for this long, so nobody can pick up a name the community still links to
 * its previous owner (a recipient looked up by @username, a name in a chat). The releasing account may take it back.
 */
export const USERNAME_HOLD_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A claim on a username another account released less than USERNAME_HOLD_DAYS ago; answered as "taken" (409). */
export class UsernameHeldError extends Error {
  constructor() {
    super('username is held after a recent change');
    this.name = 'UsernameHeldError';
  }
}

type HoldDb = Pick<Prisma.TransactionClient, 'usernameHold' | '$executeRaw'>;

/**
 * Transaction-scoped advisory locks on usernames, taken in sorted order so two transactions locking overlapping sets
 * cannot deadlock. Every claim and every release of a username takes its lock first; without it a claim could check the
 * holds before a concurrent change commits the release, then take the name the moment that change frees it.
 * Usernames are public, so the key is the name itself. O(k log k) for k names (k <= 2).
 */
export async function lockUsernames(
  tx: HoldDb,
  usernames: readonly string[],
): Promise<void> {
  for (const username of [...new Set(usernames)].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`username:${username}`}, 0))`;
  }
}

/** Refuses (UsernameHeldError) a claim on a name held for another account. Call with its lock held. O(1): primary key. */
export async function assertUsernameNotHeld(
  tx: HoldDb,
  username: string,
  claimantId: string | null,
  now: Date,
): Promise<void> {
  const hold = await tx.usernameHold.findUnique({
    where: { username },
    select: { userId: true, heldUntil: true },
  });
  if (hold && hold.heldUntil > now && hold.userId !== claimantId) {
    throw new UsernameHeldError();
  }
}

/** Holds a username its owner just gave up, for USERNAME_HOLD_DAYS from `now`. Call with its lock held. O(1). */
export async function holdReleasedUsername(
  tx: HoldDb,
  username: string,
  userId: string,
  now: Date,
): Promise<void> {
  const heldUntil = new Date(now.getTime() + USERNAME_HOLD_DAYS * DAY_MS);
  await tx.usernameHold.upsert({
    where: { username },
    create: { username, userId, heldUntil, releasedAt: now },
    update: { userId, heldUntil, releasedAt: now },
  });
}
