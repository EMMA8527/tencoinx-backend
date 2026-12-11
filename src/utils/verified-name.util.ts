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
