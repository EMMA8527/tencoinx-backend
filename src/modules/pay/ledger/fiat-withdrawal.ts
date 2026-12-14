import {
  FiatTransaction,
  Prisma,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';
import type { Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { NotificationService } from '../../../services/notification/notification.service';
import type { FlutterWaveVerifiedTransfer } from '../../../services/flutterwave/flutterwave.types';
import { bestEffort } from '../../../utils/best-effort.util';
import { fiatString } from '../../../utils/decimal.util';
import {
  logUserActivity,
  USER_ACTIVITY,
} from '../../../utils/user-activity.util';
import { postFiatEntries } from './fiat-ledger';

export type FiatWithdrawalOutcome = {
  result: 'completed' | 'failed';
  /** Shown to support: the provider's message, or why it was refused. */
  message: string;
  /** Extra provider facts to save on the transaction. */
  details?: Pick<
    Prisma.FiatTransactionUncheckedUpdateInput,
    | 'providerTransactionId'
    | 'providerReference'
    | 'narration'
    | 'requiresApproval'
    | 'approved'
    | 'metaData'
  >;
};

/**
 * Closes a withdrawal once: completes it, or fails it and returns the held amount and fee to the wallet.
 * Returns false when it was already closed.
 */
export function settleFiatWithdrawal(
  prisma: PrismaService,
  withdrawal: FiatTransaction,
  outcome: FiatWithdrawalOutcome,
): Promise<boolean> {
  return prisma.$transaction((tx) =>
    settleFiatWithdrawalIn(tx, withdrawal, outcome),
  );
}

/** settleFiatWithdrawal inside the caller's transaction, for a settlement that must commit with something else. */
export async function settleFiatWithdrawalIn(
  tx: Prisma.TransactionClient,
  withdrawal: FiatTransaction,
  outcome: FiatWithdrawalOutcome,
): Promise<boolean> {
  const completed = outcome.result === 'completed';
  const amountLabel = `${fiatString(withdrawal.amount)} ${withdrawal.currency}`;

  // Claim the row first: a duplicate webhook waits on it, then matches nothing and stops.
  const claimed = await tx.fiatTransaction.updateMany({
    where: {
      id: withdrawal.id,
      type: TransactionType.WITHDRAW,
      status: {
        in: [TransactionStatus.PENDING, TransactionStatus.PROCESSING],
      },
      confirmedAt: null,
    },
    data: {
      ...outcome.details,
      status: completed
        ? TransactionStatus.COMPLETED
        : TransactionStatus.FAILED,
      confirmed: completed,
      confirmedAt: new Date(),
      processorResponse: outcome.message,
    },
  });
  if (claimed.count !== 1) return false;

  if (!completed) {
    await postFiatEntries(tx, [
      {
        userId: withdrawal.userId,
        currency: withdrawal.currency,
        direction: 'credit',
        amount: withdrawal.totalAmount,
        source: TransactionType.WITHDRAW,
        transactionId: withdrawal.id,
        transactionGroupId: withdrawal.transactionGroupId,
        reference: withdrawal.reference,
        description: `Refund for failed ${withdrawal.description || 'withdrawal'}`,
        reason: outcome.message,
      },
    ]);
  }

  await logUserActivity(tx, {
    userId: withdrawal.userId,
    action: completed
      ? USER_ACTIVITY.FIAT_WITHDRAWAL_COMPLETED
      : USER_ACTIVITY.FIAT_WITHDRAWAL_FAILED,
    description: completed
      ? `Withdrawal of ${amountLabel} completed successfully`
      : `Withdrawal of ${amountLabel} failed: ${outcome.message}`,
    meta: { reference: withdrawal.reference, transactionId: withdrawal.id },
  });

  return true;
}

export type FiatSettlementDeps = {
  prisma: PrismaService;
  notifications: NotificationService;
  logger: Logger;
};

/**
 * settleFiatWithdrawal, then the customer's notification, sent only when this call closed the row and only after its
 * transaction committed. Returns false when the row was already closed (a duplicate webhook, or another reconciler run).
 */
export async function closeFiatWithdrawal(
  { prisma, notifications, logger }: FiatSettlementDeps,
  withdrawal: FiatTransaction,
  outcome: FiatWithdrawalOutcome,
): Promise<boolean> {
  const settled = await settleFiatWithdrawal(prisma, withdrawal, outcome);
  if (!settled) return false;
  await announceFiatWithdrawal(
    { notifications, logger },
    withdrawal,
    outcome.result,
  );
  return true;
}

/** Tells the customer how their withdrawal ended. Only after the transaction that closed it has committed. */
export async function announceFiatWithdrawal(
  { notifications, logger }: Omit<FiatSettlementDeps, 'prisma'>,
  withdrawal: FiatTransaction,
  result: FiatWithdrawalOutcome['result'],
): Promise<void> {
  await bestEffort(logger, `Withdrawal notification for ${withdrawal.id}`, () =>
    notifications.notify({
      kind: result === 'completed' ? 'withdraw.completed' : 'withdraw.failed',
      userId: withdrawal.userId,
      fiatTransactionId: withdrawal.id,
    }),
  );
}

export type VerifiedTransferResult =
  /** Amount or currency differ from the withdrawal: nothing was changed, a person must look. */
  | { outcome: 'mismatch' }
  /** Not final yet (NEW, PENDING, ...): nothing to do. */
  | { outcome: 'open'; status: string }
  | { outcome: 'settled'; result: FiatWithdrawalOutcome['result'] }
  /** Closed earlier. `paidAfterRefund`: Flutterwave says paid, but we had refunded it. */
  | { outcome: 'already-closed'; paidAfterRefund: boolean };

/** Whether a transfer is worth exactly what the withdrawal sent. */
export function isTransferOf(
  withdrawal: Pick<FiatTransaction, 'amount' | 'currency'>,
  verified: FlutterWaveVerifiedTransfer,
): boolean {
  return (
    withdrawal.amount.equals(verified.amount) &&
    withdrawal.currency === verified.currency
  );
}

/** What a final transfer writes on the withdrawal. */
export function outcomeOfTransfer(
  verified: FlutterWaveVerifiedTransfer,
  result: FiatWithdrawalOutcome['result'],
): FiatWithdrawalOutcome {
  return {
    result,
    message:
      verified.complete_message ??
      (result === 'completed'
        ? 'Transaction was successful'
        : 'Transaction failed'),
    details: {
      providerTransactionId: String(verified.id),
      providerReference: verified.reference,
      narration: verified.narration,
      requiresApproval: verified.requires_approval,
      approved: verified.is_approved,
      metaData: verified.raw,
    },
  };
}

/** A payout Flutterwave provably never received: the hold goes back. */
export const NEVER_RECEIVED: FiatWithdrawalOutcome = {
  result: 'failed',
  message:
    'Flutterwave has no record of this transfer: it was never received, so the amount was returned',
};

/**
 * Applies a transfer fetched from Flutterwave's API to the withdrawal it belongs to. The one path for the transfer webhook
 * and the reconciliation job, so they can never disagree. Only SUCCESSFUL completes and only FAILED refunds; the
 * caller has already matched the transfer to this withdrawal by our reference.
 */
export async function applyVerifiedTransfer(
  deps: FiatSettlementDeps,
  withdrawal: FiatTransaction,
  verified: FlutterWaveVerifiedTransfer,
): Promise<VerifiedTransferResult> {
  if (!isTransferOf(withdrawal, verified)) {
    deps.logger.error(
      `Flutterwave transfer ${verified.id} does not match withdrawal ${withdrawal.id}: got ${verified.amount} ${verified.currency}`,
    );
    return { outcome: 'mismatch' };
  }

  const { status } = verified;
  if (status !== 'SUCCESSFUL' && status !== 'FAILED') {
    return { outcome: 'open', status };
  }

  const completed = status === 'SUCCESSFUL';
  const settled = await closeFiatWithdrawal(
    deps,
    withdrawal,
    outcomeOfTransfer(verified, completed ? 'completed' : 'failed'),
  );

  if (settled) {
    return { outcome: 'settled', result: completed ? 'completed' : 'failed' };
  }

  // Read again: the copy we hold may predate the close.
  const current = await deps.prisma.fiatTransaction.findUnique({
    where: { id: withdrawal.id },
    select: { status: true },
  });
  const paidAfterRefund =
    completed && current?.status === TransactionStatus.FAILED;
  if (paidAfterRefund) {
    deps.logger.error(
      `Withdrawal ${withdrawal.id} was refunded but Flutterwave reports transfer ${verified.id} paid`,
    );
  }
  return { outcome: 'already-closed', paidAfterRefund };
}
