import {
  type FiatTransaction,
  Prisma,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';
import type { FlutterWaveVerifiedTransfer } from '../../../services/flutterwave/flutterwave.types';
import { fiatString } from '../../../utils/decimal.util';
import {
  logUserActivity,
  USER_ACTIVITY,
} from '../../../utils/user-activity.util';
import { lockedFiatBalance, postFiatEntries } from './fiat-ledger';
import { outcomeOfTransfer } from './fiat-withdrawal';

/**
 * Taking back a withdrawal the customer has twice: returned to the wallet, then paid by the bank (B318, D-040).
 *
 * `recoveredAmount` holds what was taken back so far. Invariants (fiat_transactions_recovered_amount_check says the first two):
 * - it is 0, or the row is a WITHDRAW that is FAILED with part of the total taken back, or COMPLETED with all of it;
 * - so what the row did to the wallet is always minus the total while open or COMPLETED, and minus `recoveredAmount` after;
 * - the ledger entries of the row add up to exactly that.
 */

export type Recoverable = {
  /** Returned to the wallet and not yet taken back. Always more than zero. */
  readonly owed: Prisma.Decimal;
  readonly inWallet: Prisma.Decimal;
};

/**
 * What can be taken back for a FAILED withdrawal. Call with its row locked; takes the wallet's lock, the order
 * settleFiatWithdrawalIn has, so neither number changes before the transaction ends. Throws when the ledger does not say what
 * the row says: then nobody knows what is owed. O(entries of the row), index transaction_id.
 */
export async function lockRecoverable(
  tx: Prisma.TransactionClient,
  withdrawal: FiatTransaction,
): Promise<Recoverable> {
  const inWallet = await lockedFiatBalance(tx, withdrawal);
  const { _sum: sum } = await tx.fiatBalanceHistory.aggregate({
    where: { transactionId: withdrawal.id },
    _sum: { beforeBalance: true, afterBalance: true },
  });
  const zero = new Prisma.Decimal(0);
  const moved = (sum.afterBalance ?? zero).minus(sum.beforeBalance ?? zero);
  const owed = withdrawal.totalAmount.minus(withdrawal.recoveredAmount);
  if (
    withdrawal.status !== TransactionStatus.FAILED ||
    !owed.isPositive() ||
    owed.isZero() ||
    !moved.negated().equals(withdrawal.recoveredAmount)
  ) {
    throw new Error(
      `Withdrawal ${withdrawal.id}: the ledger moved ${fiatString(moved)}, ${fiatString(withdrawal.recoveredAmount)} is recorded as taken back`,
    );
  }
  return { owed, inWallet };
}

/**
 * Takes back what is owed, or all the wallet holds when that is less. All of it taken: the withdrawal is COMPLETED, which is
 * what happened, and leaves the review queue. Otherwise it stays FAILED and in the queue. Call with the row locked, after
 * Flutterwave said that it paid `transfer`; the caller has seen that the wallet is not empty.
 */
export async function recoverFiatWithdrawalIn(
  tx: Prisma.TransactionClient,
  withdrawal: FiatTransaction,
  transfer: FlutterWaveVerifiedTransfer,
): Promise<{
  readonly taken: Prisma.Decimal;
  readonly stillOwed: Prisma.Decimal;
  readonly ledgerEntryId: string;
}> {
  const { owed, inWallet } = await lockRecoverable(tx, withdrawal);
  const taken = Prisma.Decimal.min(owed, inWallet);
  const stillOwed = owed.minus(taken);
  const { id, userId, currency, reference } = withdrawal;

  // Refuses an amount that is not more than zero.
  const [ledgerEntryId] = await postFiatEntries(tx, [
    {
      userId,
      currency,
      direction: 'debit',
      amount: taken,
      source: TransactionType.WITHDRAW,
      transactionId: id,
      transactionGroupId: withdrawal.transactionGroupId,
      reference,
      description: `Taken back: the bank paid withdrawal ${reference} after it was refunded`,
    },
  ]);

  const { message, details } = outcomeOfTransfer(transfer, 'completed');
  const { count } = await tx.fiatTransaction.updateMany({
    where: {
      id,
      status: TransactionStatus.FAILED,
      recoveredAmount: withdrawal.recoveredAmount,
    },
    data: {
      recoveredAmount: withdrawal.recoveredAmount.plus(taken),
      ...(stillOwed.isZero()
        ? {
            ...details,
            status: TransactionStatus.COMPLETED,
            confirmed: true,
            confirmedAt: new Date(),
            processorResponse: message,
            needsReview: false,
            reviewReason: null,
          }
        : {}),
    },
  });
  if (count !== 1) {
    throw new Error(`Withdrawal ${id} changed while its row was locked`);
  }

  await logUserActivity(tx, {
    userId,
    action: USER_ACTIVITY.FIAT_WITHDRAWAL_RECOVERED,
    description: `Took back ${fiatString(taken)} ${currency}: the bank paid withdrawal ${reference} after it was refunded`,
    meta: { reference, transactionId: id },
  });
  return { taken, stillOwed, ledgerEntryId };
}
