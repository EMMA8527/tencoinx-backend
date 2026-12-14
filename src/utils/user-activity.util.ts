import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/** Customer activity recorded in `user_audit_logs` (read by the admin dashboard). */
export const USER_ACTIVITY = {
  PHONE_VERIFIED: 'PHONE_VERIFIED',
  KYC_VERIFIED: 'KYC_VERIFIED',
  KYC_FAILED: 'KYC_FAILED',
  KYC_UNDER_REVIEW: 'KYC_UNDER_REVIEW',
  VIRTUAL_ACCOUNT_CREATED: 'VIRTUAL_ACCOUNT_CREATED',
  PAYOUT_ACCOUNT_ADDED: 'PAYOUT_ACCOUNT_ADDED',
  CRYPTO_WALLET_CREATED: 'CRYPTO_WALLET_CREATED',
  FIAT_DEPOSIT_RECEIVED: 'FIAT_DEPOSIT_RECEIVED',
  CRYPTO_DEPOSIT_RECEIVED: 'CRYPTO_DEPOSIT_RECEIVED',
  FIAT_WITHDRAWAL_REQUESTED: 'FIAT_WITHDRAWAL_REQUESTED',
  FIAT_WITHDRAWAL_COMPLETED: 'FIAT_WITHDRAWAL_COMPLETED',
  FIAT_WITHDRAWAL_FAILED: 'FIAT_WITHDRAWAL_FAILED',
  FIAT_WITHDRAWAL_RECOVERED: 'FIAT_WITHDRAWAL_RECOVERED',
  FIAT_TRANSFER_SENT: 'FIAT_TRANSFER_SENT',
  CRYPTO_WITHDRAWAL_REQUESTED: 'CRYPTO_WITHDRAWAL_REQUESTED',
  CRYPTO_BUY_PLACED: 'CRYPTO_BUY_PLACED',
  CRYPTO_SELL_PLACED: 'CRYPTO_SELL_PLACED',
  NAME_CHANGED: 'NAME_CHANGED',
  USERNAME_CHANGED: 'USERNAME_CHANGED',
  /** YC4: the customer saved their own address. Never the address itself. */
  ADDRESS_DECLARED: 'ADDRESS_DECLARED',
  /** B28.2 N2: an unverified number was removed because another account verified it. */
  PHONE_RELEASED: 'PHONE_RELEASED',
  /** B28.2 N4: a name correction cleared a KYC review held only for the name. */
  KYC_REVIEW_CLEARED: 'KYC_REVIEW_CLEARED',
} as const;

const logger = new Logger('UserActivity');

/**
 * Records a customer activity. Pass the transaction client when inside `$transaction`.
 * Outside a transaction, failures are logged and never break the main flow. Inside one they are rethrown: Postgres has
 * already aborted the transaction, so swallowing the error would roll everything back while the caller reports success.
 */
export async function logUserActivity(
  db: Pick<Prisma.TransactionClient, 'userAuditLog'>,
  data: {
    userId: string;
    action: (typeof USER_ACTIVITY)[keyof typeof USER_ACTIVITY];
    description: string;
    meta?: Prisma.InputJsonValue;
    ipAddress?: string | null;
  },
) {
  try {
    await db.userAuditLog.create({ data });
  } catch (error) {
    // Prisma removes $connect from transaction clients.
    const inTransaction =
      typeof (db as { $connect?: unknown }).$connect !== 'function';
    if (inTransaction) throw error;
    logger.warn(
      `Failed to record ${data.action} for ${data.userId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
