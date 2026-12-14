import { Injectable, Logger } from '@nestjs/common';
import type { FiatTransaction, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { FlutterWaveService } from '../../../services/flutterwave/flutterwave.service';
import type { FlutterWaveVerifiedTransfer } from '../../../services/flutterwave/flutterwave.types';
import { NotificationService } from '../../../services/notification/notification.service';
import { bestEffort } from '../../../utils/best-effort.util';
import { fiatString } from '../../../utils/decimal.util';
import { holdOpenAccount } from '../../../utils/row-locks.util';
import { isTransferOf } from '../../pay/ledger/fiat-withdrawal';
import {
  lockRecoverable,
  recoverFiatWithdrawalIn,
} from '../../pay/ledger/fiat-recovery';
import { lookupPayout } from '../../reconciliation/payout-lookup';
import {
  type Executed,
  idIn,
  type Inspection,
  type PreparedAction,
  type ProposalHandler,
} from '../proposals/proposal-kinds';
import { conflict } from '../shared/admin-errors';
import { lockFiatRow, NOT_WAITING, unclear } from './review-proposals';
import { fiatMayBeRecovered } from './review-rules';

/**
 * Takes back money a customer has twice (B318): a bank withdrawal we returned to the wallet, which the bank then paid. Both
 * times it is asked for, Flutterwave itself must say that it paid this very transfer. Takes what is still owed, or all the
 * wallet holds when that is less: then the item stays, with the rest.
 */
@Injectable()
export class RecoverPayment implements ProposalHandler {
  private readonly logger = new Logger(RecoverPayment.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly flutterWave: FlutterWaveService,
    private readonly notifications: NotificationService,
  ) {}

  async prepare(input: Prisma.JsonObject): Promise<PreparedAction> {
    const transactionId = idIn(input, 'transactionId');
    const row = await this.prisma.fiatTransaction.findUnique({
      where: { id: transactionId },
    });
    if (!row || !fiatMayBeRecovered(row)) throw conflict(NOT_WAITING);
    const transfer = await this.paidTransfer(row);
    return {
      resource: 'FIAT',
      resourceId: transactionId,
      input: { transactionId },
      customerId: row.userId,
      inspect: (tx) => this.inspect(tx, transactionId, transfer),
      run: (tx) => this.run(tx, transactionId, transfer),
    };
  }

  /**
   * The transfer Flutterwave paid. By the id we noted first; when that one was not paid, by our reference, because the
   * payment may have been another try of the same withdrawal. Only when both answers are clear is it known not to be paid.
   */
  private async paidTransfer(
    row: FiatTransaction,
  ): Promise<FlutterWaveVerifiedTransfer> {
    const now = new Date();
    const view = await lookupPayout(this.flutterWave, row, now);
    if (view.kind === 'found' && isPaymentOf(row, view.record)) {
      return view.record;
    }
    let unknown = view.kind === 'unclear' ? view.reason : null;
    if (row.providerTransactionId !== null) {
      const byReference = await lookupPayout(
        this.flutterWave,
        { ...row, providerTransactionId: null },
        now,
      );
      if (
        byReference.kind === 'found' &&
        isPaymentOf(row, byReference.record)
      ) {
        return byReference.record;
      }
      if (byReference.kind === 'unclear') unknown ??= byReference.reason;
    }
    if (unknown !== null) {
      this.logger.warn(`withdrawal ${row.id} not looked up: ${unknown}`);
      throw unclear();
    }
    throw conflict(
      'Flutterwave does not say that it paid this withdrawal. Nothing can be taken back.',
    );
  }

  private async inspect(
    tx: Prisma.TransactionClient,
    transactionId: string,
    transfer: FlutterWaveVerifiedTransfer,
  ): Promise<Inspection> {
    const row = await lockFiatRow(tx, transactionId);
    if (!fiatMayBeRecovered(row)) throw conflict(NOT_WAITING);
    const { owed, inWallet } = await lockRecoverable(tx, row);
    if (!(await holdOpenAccount(tx, row.userId))) {
      throw conflict('The customer closed this account.');
    }
    if (inWallet.isZero()) {
      throw conflict('There is nothing in the wallet to take back now.');
    }
    const money = (amount: Prisma.Decimal) =>
      `${fiatString(amount)} ${row.currency}`;
    return {
      summary: `Take back up to ${money(owed)} for withdrawal ${row.reference}, which the bank paid after we had returned the money`,
      changes: [
        // The figures it is made on: whoever decides may not see transactions, and this one changes when it is approved.
        { field: 'bankPaid', before: money(row.amount), after: null },
        { field: 'returned', before: money(row.totalAmount), after: null },
        {
          field: 'takenBack',
          before: money(row.recoveredAmount),
          after: null,
        },
        { field: 'owed', before: money(owed), after: null },
        { field: 'inWallet', before: money(inWallet), after: null },
        { field: 'provider', before: null, after: transfer.status },
      ],
      // Not what the wallet holds: it changes with every payment, and what can be taken is decided when this is approved.
      snapshot: {
        status: row.status,
        reason: row.reviewReason,
        amount: row.amount.toFixed(),
        total: row.totalAmount.toFixed(),
        owed: owed.toFixed(),
        currency: row.currency,
        transfer: String(transfer.id),
      },
    };
  }

  private async run(
    tx: Prisma.TransactionClient,
    transactionId: string,
    transfer: FlutterWaveVerifiedTransfer,
  ): Promise<Executed> {
    // inspect holds the row, the wallet and the account.
    const row = await tx.fiatTransaction.findUniqueOrThrow({
      where: { id: transactionId },
    });
    const { taken, stillOwed, ledgerEntryId } = await recoverFiatWithdrawalIn(
      tx,
      row,
      transfer,
    );
    const { userId, currency, reference } = row;
    return {
      audit: {
        action: 'withdrawal.recovered',
        resource: 'customer',
        resourceId: userId,
        description: `Took back ${fiatString(taken)} ${currency} for a withdrawal the bank paid after it was returned (${reference}). Still owed: ${fiatString(stillOwed)} ${currency}`,
      },
      afterCommit: () =>
        bestEffort(this.logger, `Recovery notification for ${reference}`, () =>
          this.notifications.notify({
            kind: 'withdraw.recovered',
            userId,
            ledgerEntryId,
          }),
        ),
    };
  }
}

const isPaymentOf = (
  row: FiatTransaction,
  transfer: FlutterWaveVerifiedTransfer,
): boolean => transfer.status === 'SUCCESSFUL' && isTransferOf(row, transfer);
