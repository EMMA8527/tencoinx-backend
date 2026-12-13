import { ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isTransientTransactionConflict } from './prisma-error.util';

/**
 * THE GLOBAL LOCK ORDER (B28.3 R2, R3). Every transaction that takes more than one of these takes them in this order,
 * skipping the ones it does not need, so no two transactions can each hold what the other waits for (a deadlock, 40P01).
 *
 *  1. Event locks, always first and only on their own path: `flw-charge:<id>` (charge-deposit.ts) and
 *     `oxs-deposit:<id>` (openxswitch-webhook.ts) advisory locks.
 *  2. The customer's `user_profiles` row, FOR UPDATE (lockProfileRow): phone verification, the name edit, account
 *     deletion, the Dojah webhook.
 *  3. The `phone:<sha256>` advisory lock (phone verification only, profile.service.ts lockPhoneNumber).
 *  4. `users` rows, in ascending id, in ONE statement when there are several (phone verification locks itself and every
 *     unverified holder of the number together). Writers take FOR NO KEY UPDATE, the lock a plain UPDATE takes, so the
 *     FOR KEY SHARE that every foreign-key insert (audit rows, KYC history, virtual accounts) takes on its user row never
 *     waits for it; sign-in and the username change take FOR UPDATE on their own row only and take nothing in 2 or 3.
 *  5. `user_sessions` rows (account deletion, password reset and change: after the user row).
 *  6. Name and identity advisory locks: `username:<name>` in sorted order (username-hold.util.ts, after the user row in
 *     the username change; sign-up holds no existing row), `kyc-identity:<sha256>` (Dojah, after the profile row).
 *  7. Money: `fiat-wallet:<user>:<currency>` advisory locks in sorted order (lockFiatWallets), then the crypto wallet row
 *     (lockCryptoWallet). The money paths read `users` FOR SHARE on either side of the wallet locks (sendMoney after,
 *     the charge deposit before); that is allowed because share locks never wait for each other and no transaction that
 *     holds a `users` or `user_profiles` row exclusively (steps 2 to 4) ever takes a lock in step 7.
 *
 * A path that cannot follow the order must say why in place. Any deadlock that still happens is answered as a 503 that
 * asks the customer to try again (rethrowTransientConflictAs503): Postgres rolled the whole transaction back.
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
