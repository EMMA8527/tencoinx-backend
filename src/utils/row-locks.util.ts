import {
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { AccountStatus, Prisma } from '@prisma/client';
import { API_MESSAGES } from '../common/constants/api-messages';
import { isTransientTransactionConflict } from './prisma-error.util';

/**
 * THE GLOBAL LOCK ORDER (B28.3 R2, R3; B28.4). Every transaction that takes more than one of these takes them in this
 * order, skipping the ones it does not need, so no two transactions can each hold what the other waits for (a deadlock,
 * 40P01).
 *
 *  1. Event locks, always first and only on their own path: `flw-charge:<id>` (charge-deposit.ts) and
 *     a crypto deposit's (wallet-events.ts; names in wallet-provider-keys.ts) advisory locks.
 *  2. `user_profiles` rows: the customer's own, FOR UPDATE (lockProfileRow: phone verification, the name edit, account
 *     deletion; the Dojah webhook locks the same row itself), or several in ascending id, in one statement
 *     (lockPushTokenRows: the push-token save and the clearing of dead tokens).
 *  3. The `phone:<sha256>` advisory lock (phone verification only, profile.service.ts lockPhoneNumber).
 *  4. `users` rows, in ascending id, in ONE statement when there are several (phone verification locks itself and every
 *     unverified holder of the number together; every sign-in locks its own row, lockAccountState, B218). Writers take
 *     FOR NO KEY UPDATE, the lock an UPDATE of ordinary columns takes, so the FOR KEY SHARE that every foreign-key insert
 *     (audit rows, KYC history, sessions) takes on its user row never waits for it. The one exception is the username
 *     change, FOR UPDATE on its own row: `username` is in a unique index, so its UPDATE takes that lock whatever was
 *     asked for first. It takes nothing in 2, 3, 5, 6 or 8.
 *  5. `user_sessions` rows, in ascending id (lockActiveSessions: both device sign-outs, password reset and change,
 *     account deletion), the one a PIN sign-in replaces (openSession, after the user row), or the one a push token is
 *     registered from (lockPushTokenRows, FOR SHARE).
 *  6. `user_devices` rows, in ascending id: all of the customer's (lockUserDevices: sign-in, after the user
 *     row), the ones whose pushes end with their sessions (endDevicePush: every sign-out, password reset and change,
 *     account deletion; after the sessions), or the holders of a push token (lockPushTokenRows, after the profiles and the
 *     session). The last two FOR UPDATE, because `push_token` is in a unique index.
 *  7. Name and identity advisory locks: `username:<name>` in sorted order (username-hold.util.ts, after the user row in
 *     the username change; sign-up holds no existing row), `kyc-identity:<keyed hash>` (Dojah, after the profile row;
 *     identity-vault.service.ts).
 *  8. Money: `fiat-wallet:<user>:<currency>` advisory locks in sorted order (lockFiatWallets), then the crypto wallet row
 *     (lockCryptoWallet). The money paths read `users` FOR SHARE on either side of the wallet locks (sendMoney after,
 *     the charge deposit before); that is allowed because share locks never wait for each other and no transaction that
 *     holds a `users` or `user_profiles` row exclusively (steps 2 to 4) ever takes a lock in step 8.
 *
 * The Yellow Card catalog sync (YC3) is outside the list: it locks its own `provider_catalog_syncs` row first, then writes
 * only the provider tables, which no other transaction writes. It takes nothing above and nothing above takes it.
 *
 * Foreign-key inserts take FOR KEY SHARE on the rows they name, outside this order. On `users` only the username change
 * makes them wait, and while it holds that row it waits only for a username lock, which no inserter holds. That covers the paths that insert first and write
 * the profile after: the virtual account (profile.service.ts createVirtualAccount) and mobile money (linkMobileMoneyAccount)
 * hold FOR KEY SHARE on the user row while they wait for the profile row, the reverse of 2 then 4, and cannot deadlock
 * with phone verification, the name edit or deletion, whose user-row lock does not conflict with it.
 *
 * A path that cannot follow the order must say why in place. A deadlock that still happens rolls the whole transaction
 * back. Three endpoints answer it as a 503 that asks the customer to try again (rethrowTransientConflictAs503): phone
 * verification, the name edit and account deletion. Everywhere else it is the HTTP filter's generic 500.
 */

/** The customer's profile row, FOR UPDATE: step 2 of the lock order. Whether the row exists. O(1), the primary key. */
export async function lockProfileRow(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<boolean> {
  const locked = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT user_id FROM user_profiles WHERE user_id = ${userId}::uuid FOR UPDATE`;
  return locked.length > 0;
}

/**
 * B207: refuses (401, what AuthGuard answers once deletion has revoked the sessions) when the account was deleted after
 * the request passed AuthGuard. Call with the profile row locked (lockProfileRow): deletion locks it first too, so the
 * answer cannot change before this transaction ends. O(1), the primary key.
 */
export async function assertAccountNotDeleted(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { deletedAt: true },
  });
  if (!user || user.deletedAt !== null) throw new UnauthorizedException();
}

/** What decides whether an account may sign in, as committed when the lock was granted. */
export type AccountState = {
  deletedAt: Date | null;
  accountStatus: AccountStatus;
};

/**
 * Step 4: the customer's user row, FOR NO KEY UPDATE, and its state read by the same statement; null without a row. After
 * a wait, Postgres returns the row as the other transaction committed it, so the state is current and cannot change
 * before this transaction ends. O(1), the primary key.
 */
export async function lockAccountState(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<AccountState | null> {
  const [locked] = await tx.$queryRaw<AccountState[]>`
    SELECT deleted_at AS "deletedAt", account_status AS "accountStatus"
    FROM users WHERE id = ${userId}::uuid
    FOR NO KEY UPDATE`;
  return locked ?? null;
}

/**
 * D-034: for a transaction on an account's money, after its wallet locks (step 8, where `users` is read FOR
 * SHARE): refuses, with AuthGuard's own 401, an account that was frozen, suspended or deleted since the request passed
 * AuthGuard. A freeze waits for this lock: it either came first, and nothing leaves, or comes after the money was recorded.
 * O(1), the primary key.
 */
export async function assertAccountActive(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  const active = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users
    WHERE id = ${userId}::uuid AND deleted_at IS NULL AND account_status = 'ACTIVE'
    FOR SHARE`;
  if (active.length === 0) throw new UnauthorizedException();
}

/**
 * For staff acting on an account's money, after its wallet locks, as assertAccountActive: whether the account is open, frozen
 * or not. Closing it waits for this transaction. O(1), the primary key.
 */
export async function holdOpenAccount(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<boolean> {
  const open = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE id = ${userId}::uuid AND deleted_at IS NULL FOR SHARE`;
  return open.length === 1;
}

/**
 * B287: assertAccountActive for a transaction that takes money out of an account (a withdrawal, a crypto send, a sale):
 * a locked account (`funds_locked`) is refused too, with a 403. Setting the lock waits for this one, as a freeze does.
 */
export async function assertFundsMovable(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  const [account] = await tx.$queryRaw<{ fundsLocked: boolean }[]>`
    SELECT funds_locked AS "fundsLocked" FROM users
    WHERE id = ${userId}::uuid AND deleted_at IS NULL AND account_status = 'ACTIVE'
    FOR SHARE`;
  if (!account) throw new UnauthorizedException();
  assertFundsNotLocked(account);
}

/** B287: an early refusal, before any lookup or provider call. assertFundsMovable decides, under the lock. */
export function assertFundsNotLocked(account: { fundsLocked: boolean }): void {
  if (account.fundsLocked) {
    throw new ForbiddenException(API_MESSAGES.FUNDS_LOCKED);
  }
}

/**
 * Step 5: the customer's active sessions (one device's when `deviceId` is given), in ascending id, before they are
 * revoked. O(k log k) for k sessions, index (user_id, status).
 */
export async function lockActiveSessions(
  tx: Prisma.TransactionClient,
  userId: string,
  deviceId: string | null = null,
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM user_sessions
    WHERE user_id = ${userId}::uuid AND status = 'ACTIVE'
      AND (${deviceId}::uuid IS NULL OR device_id = ${deviceId}::uuid)
    ORDER BY id
    FOR NO KEY UPDATE`;
}

/** Step 6: every device of the customer, in ascending id. How many there are. O(k log k), index (user_id, device_id). */
export async function lockUserDevices(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<number> {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM user_devices WHERE user_id = ${userId}::uuid
    ORDER BY id
    FOR NO KEY UPDATE`;
  return locked.length;
}

/**
 * Step 6: ends pushes to the customer's devices (all; `only` one; or all `except` one) by clearing their tokens, whatever
 * state their sessions are in: a token outlives a session that ran out, so revoking the active sessions is not enough.
 * Call it in the transaction that revokes the sessions, after lockActiveSessions. A registration still under way then
 * either committed first, and is cleared here, or finds its session revoked (lockPushTokenRows). O(k log k) for k devices.
 */
export async function endDevicePush(
  tx: Prisma.TransactionClient,
  userId: string,
  {
    only = null,
    except = null,
  }: { only?: string | null; except?: string | null } = {},
): Promise<void> {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM user_devices
    WHERE user_id = ${userId}::uuid
      AND (${only}::uuid IS NULL OR id = ${only}::uuid)
      AND (${except}::uuid IS NULL OR id <> ${except}::uuid)
    ORDER BY id
    FOR UPDATE`;
  await tx.userDevice.updateMany({
    where: { id: { in: locked.map(({ id }) => id) }, pushToken: { not: null } },
    data: { pushToken: null, pushTokenUpdatedAt: new Date() },
  });
}

/** The rows lockPushTokenRows locked. Write only these: a row outside the sets would be locked out of order. */
export type LockedPushTokenRows = {
  profileIds: string[];
  deviceIds: string[];
};

/**
 * B202: steps 2 then 6 for push tokens: every profile, then every device, that holds one of `tokens`, plus the ones
 * `registering` a token, each set in ascending id in one statement before anything is written. Two phones swapping
 * accounts then take turns instead of each clearing the row the other is writing. Devices are FOR UPDATE, the lock a
 * change of `push_token` (unique index) takes anyway, so it is never upgraded halfway.
 * Between them (step 5) the session that registers is locked FOR SHARE and must still be active, else a 401: it may have
 * been revoked after AuthGuard let the request in, and its token would then outlive the sign-out or password reset.
 * O(profiles): `push_notification_token` has no index, as for the UPDATE that follows; devices by unique index.
 */
export async function lockPushTokenRows(
  tx: Prisma.TransactionClient,
  tokens: readonly string[],
  registering: {
    userId: string;
    sessionId: string;
    deviceId: string | null;
  } | null = null,
): Promise<LockedPushTokenRows> {
  const userId = registering?.userId ?? null;
  const deviceId = registering?.deviceId ?? null;
  const profiles = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM user_profiles
    WHERE push_notification_token = ANY(${[...tokens]}::text[]) OR user_id = ${userId}::uuid
    ORDER BY id
    FOR NO KEY UPDATE`;
  if (registering) {
    const [session] = await tx.$queryRaw<{ active: boolean }[]>`
      SELECT status = 'ACTIVE' AS active FROM user_sessions
      WHERE id = ${registering.sessionId}::uuid
      FOR SHARE`;
    if (!session?.active) throw new UnauthorizedException();
  }
  const devices = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM user_devices
    WHERE push_token = ANY(${[...tokens]}::text[])
      OR (id = ${deviceId}::uuid AND user_id = ${userId}::uuid)
    ORDER BY id
    FOR UPDATE`;
  return {
    profileIds: profiles.map(({ id }) => id),
    deviceIds: devices.map(({ id }) => id),
  };
}

/**
 * B28.3 R2: a deadlock or serialization failure (Postgres rolled the transaction back) as a 503 with `message`, which
 * must ask the customer to try again; anything else is rethrown unchanged.
 */
export function rethrowTransientConflictAs503(
  error: unknown,
  message: string,
): never {
  if (isTransientTransactionConflict(error)) {
    throw new ServiceUnavailableException(message);
  }
  throw error;
}
