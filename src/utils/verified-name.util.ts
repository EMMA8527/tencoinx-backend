import { BadRequestException, type Logger } from '@nestjs/common';
import {
  readStoredVerifiedName,
  STORED_VERIFIED_NAME_SELECT,
  type StoredVerifiedName,
  type StoredVerifiedNameColumns,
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

/** The profile columns a verified identity is read from: the verified flag and the stored KYC name parts. */
export type VerifiedIdentityColumns = StoredVerifiedNameColumns & {
  identityVerified: boolean;
};

/** Prisma `select` for VerifiedIdentityColumns. */
export const VERIFIED_IDENTITY_SELECT = {
  identityVerified: true,
  ...STORED_VERIFIED_NAME_SELECT,
} as const;

/**
 * D-019 (B28.1 F4): the customer's verified identity, for every call that names them to a provider or opens a money rail
 * in their name: crypto buys and the buy quotes that place a Quidax order, naira virtual accounts, mobile money accounts
 * and mobile money payouts; and (D-030) for sending crypto and giving out an address to receive it. Fail closed, with no fallback to the typed name:
 * - the identity must be verified (identityVerified) AND its name parts readable. A profile with kycStatus VERIFIED but
 *   no name (B118) or with the flag but no parts is refused, never named by what the customer typed;
 * - not verified: a 400 with `notVerifiedMessage` ("Verify your identity before ..."), the wording bank withdrawals use;
 * - unreadable: a 400 to support, logged with the user id only (requireVerifiedName).
 * Never logs or throws a name. O(length).
 */
export function requireVerifiedIdentity(
  profile: VerifiedIdentityColumns | null | undefined,
  notVerifiedMessage: string,
  refusal: VerifiedNameRefusal,
): VerifiedName {
  return requireVerifiedName(
    profile?.identityVerified === true
      ? readStoredVerifiedName(profile)
      : { kind: 'none' },
    notVerifiedMessage,
    refusal,
  );
}

/** D-019: the refusals, one per action, worded like the bank-withdrawal one. Shipped apps show the message as sent. */
export const VERIFY_BEFORE = {
  buy: 'Verify your identity before buying crypto',
  virtualAccount: 'Verify your identity before creating a virtual account',
  mobileMoneyLink: 'Verify your identity before linking a mobile money account',
  cryptoSend: 'Verify your identity before sending crypto',
  cryptoReceive: 'Verify your identity before receiving crypto',
  mobileMoneyPayout: 'Verify your identity before withdrawing to mobile money',
} as const;
