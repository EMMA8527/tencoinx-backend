import {
  FiatTransaction,
  Prisma,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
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
  const completed = outcome.result === 'completed';
  const amountLabel = `${fiatString(withdrawal.amount)} ${withdrawal.currency}`;

  return prisma.$transaction(async (tx) => {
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
  });
}
