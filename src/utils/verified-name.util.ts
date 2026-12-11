import { BadRequestException, type Logger } from '@nestjs/common';
import {
  type StoredVerifiedName,
  VERIFIED_NAME_UNREADABLE,
  type VerifiedName,
} from './name-match.util';

/** Who is refused, and for what, when the stored verified name cannot be used. Logged with the user id, never a name. */
export type VerifiedNameRefusal = {
  logger: Pick<Logger, 'error'>;
  userId: string;
  /** The refused action, as the log line starts: "Sale", "Bank account", "Withdrawal". */
  action: string;
};

/**
 * B26.3: the one reading of a stored verified (KYC) name for every payout check (crypto sales, adding a bank account,
 * bank withdrawals), so the three cannot drift apart.
 * - ok: the name.
 * - none: a 400 with `notVerifiedMessage` (each caller's own wording; shipped apps show it as sent).
 * - unreadable: a 400 to support (VERIFIED_NAME_UNREADABLE), logged at error with the user id only. Fail closed.
 * Never logs or throws a name: the exhaustive default reports the unknown kind alone. O(1).
 */
export function requireVerifiedName(
  stored: StoredVerifiedName,
  notVerifiedMessage: string,
  refusal: VerifiedNameRefusal,
): VerifiedName {
  switch (stored.kind) {
    case 'ok':
      return stored.name;
    case 'none':
      throw new BadRequestException(notVerifiedMessage);
    case 'unreadable':
      refusal.logger.error(
        `${refusal.action} refused for user ${refusal.userId}: the stored verified name has no readable parts`,
      );
      throw new BadRequestException(VERIFIED_NAME_UNREADABLE);
    default: {
      const unreachable: never = stored;
      // Only the kind: a future variant may carry the name, which must never reach a log or an error message.
      const kind = String((unreachable as { kind?: unknown }).kind);
      refusal.logger.error(
        `${refusal.action} refused for user ${refusal.userId}: unhandled stored verified name kind ${kind}`,
      );
      throw new Error(`Unhandled stored verified name kind ${kind}`);
    }
  }
}

/** The sign-up name columns a provider name falls back to (users.first_name, other_name, last_name). */
export type SignupNameParts = {
  firstName: string;
  otherName: string | null;
  lastName: string;
};

/**
 * The person's name as a provider that wants one is given it (Quidax buys, Flutterwave virtual accounts, mobile money).
 * `verified` comes from the Dojah record; `signup` is the customer's own sign-up name, used only before any identity is
 * verified (B127, D-013).
 */
export type ProviderPersonName = {
  readonly source: 'verified' | 'signup';
  readonly first: string;
  readonly middle: string | null;
  readonly last: string;
  /** first, middle (when there is one), last, single-spaced. */
  readonly full: string;
};

/**
 * B127 (D-013): the name to give a provider. The verified (KYC) parts once there are any, so an identity-bound provider
 * check (Quidax compares the payer's name before approving a buy's deposit) sees the government-record name, never one
 * the customer typed. Before verification, the sign-up name, as these calls always sent. A stored name that cannot be
 * read is refused like every other verified-name reader (requireVerifiedName): logged with the user id, 400 to support.
 * Never logs or throws a name. Pure apart from the log line, O(length).
 */
export function providerPersonName(
  stored: StoredVerifiedName,
  signup: SignupNameParts,
  refusal: VerifiedNameRefusal,
): ProviderPersonName {
  if (stored.kind === 'none') {
    const middle = signup.otherName?.trim() || null;
    return {
      source: 'signup',
      first: signup.firstName,
      middle,
      last: signup.lastName,
      full: [signup.firstName, middle, signup.lastName]
        .filter((part): part is string => Boolean(part))
        .join(' '),
    };
  }
  const name = requireVerifiedName(stored, VERIFIED_NAME_UNREADABLE, refusal);
  return {
    source: 'verified',
    first: name.first,
    middle: name.middle,
    last: name.last,
    full: name.full,
  };
}
