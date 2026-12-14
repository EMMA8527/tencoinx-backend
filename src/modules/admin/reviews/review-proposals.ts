import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  type FiatTransaction,
  MissingDepositStatus,
  type MissingWalletDeposit,
  type Prisma,
  type UnmatchedDeposit,
  UnmatchedDepositStatus,
} from '@prisma/client';
import { reconcileConfig } from '../../../config/env.config';
import { PrismaService } from '../../../prisma/prisma.service';
import { FlutterWaveService } from '../../../services/flutterwave/flutterwave.service';
import type { FlutterWaveVerifiedTransaction } from '../../../services/flutterwave/flutterwave.types';
import { NotificationService } from '../../../services/notification/notification.service';
import { bestEffort } from '../../../utils/best-effort.util';
import { decimalString, fiatString } from '../../../utils/decimal.util';
import { redactForLog } from '../../../utils/text.util';
import {
  announceFiatWithdrawal,
  type FiatWithdrawalOutcome,
  isTransferOf,
  NEVER_RECEIVED,
  outcomeOfTransfer,
  settleFiatWithdrawalIn,
} from '../../pay/ledger/fiat-withdrawal';
import {
  doubtFromAccount,
  doubtFromRow,
  lookupPayout,
} from '../../reconciliation/payout-lookup';
import { CLOSED_WITHOUT_ID } from '../../reconciliation/missing-deposit';
import {
  creditParkedCharge,
  findDeposit,
  isSupportedPaymentType,
  lockCharge,
  planChargeCredit,
} from '../../webhook/charge-deposit';
import { classifyChargeStatus } from '../../webhook/charge-status';
import {
  type Decision,
  type Executed,
  idIn,
  type Inspection,
  type PreparedAction,
  type ProposalHandler,
} from '../proposals/proposal-kinds';
import { conflict } from '../shared/admin-errors';
import { providerName } from '../transactions/transaction-rows';
import {
  depositMayBeClosed,
  depositMayBeCredited,
  fiatMayBeClosed,
  fiatMayBeReturned,
  missingDepositMayBeClosed,
  type ReviewSource,
} from './review-rules';

export const NOT_WAITING = 'This item is not waiting for this any more.';
/** No clear answer moves no money and changes nothing: the proposal, if there is one, stays open. */
export const unclear = () =>
  new ServiceUnavailableException(
    'Flutterwave gave no clear answer. Nothing was changed. Try again in a few minutes.',
  );

const resolvedBy = ({ approverId }: Decision) => `admin:${approverId}`;

/** Credits a bank deposit that was parked, to the customer the proposer named. Amounts from Flutterwave, asked now. */
@Injectable()
export class CreditDeposit implements ProposalHandler {
  private readonly logger = new Logger(CreditDeposit.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly flutterWave: FlutterWaveService,
    private readonly notifications: NotificationService,
  ) {}

  async prepare(input: Prisma.JsonObject): Promise<PreparedAction> {
    const depositId = idIn(input, 'depositId');
    const row = await this.prisma.unmatchedDeposit.findUnique({
      where: { id: depositId },
    });
    if (!row || !depositMayBeCredited(row)) throw conflict(NOT_WAITING);
    const asked = input.customerId ? idIn(input, 'customerId') : null;
    const customerId = row.userId ?? asked;
    if (customerId === null) {
      throw new BadRequestException([
        'customerId is needed: nobody is known to own this deposit',
      ]);
    }
    if (asked !== null && asked !== customerId) {
      throw conflict('This deposit belongs to another customer.');
    }
    const verified = await this.verify(row);
    return {
      resource: 'UNMATCHED_DEPOSIT',
      resourceId: depositId,
      input: { depositId, customerId },
      customerId,
      inspect: (tx) => this.inspect(tx, depositId, customerId, verified),
      run: (tx, decision) =>
        this.run(tx, depositId, customerId, verified, decision),
    };
  }

  private async verify(row: {
    providerTransactionId: string;
    providerReference: string;
    currency: string;
  }): Promise<FlutterWaveVerifiedTransaction> {
    const verified = await this.flutterWave
      .verifyTransaction(row.providerTransactionId)
      .catch((error: unknown) => {
        this.logger.warn(
          `parked charge ${row.providerTransactionId} not verified: ${redactForLog(error)}`,
        );
        throw unclear();
      });
    if (
      String(verified.id) !== row.providerTransactionId ||
      verified.flw_ref !== row.providerReference ||
      verified.currency !== row.currency.toUpperCase()
    ) {
      throw conflict('Flutterwave now describes another payment.');
    }
    switch (classifyChargeStatus(verified.status)) {
      case 'credit':
        return verified;
      case 'final-no-credit':
        throw conflict('Flutterwave now says this payment failed.');
      case 'not-final':
        throw unclear();
    }
  }

  private async inspect(
    tx: Prisma.TransactionClient,
    depositId: string,
    customerId: string,
    verified: FlutterWaveVerifiedTransaction,
  ): Promise<Inspection> {
    // First, before the row is read: the resolver contract on UnmatchedDeposit.
    await lockCharge(tx, verified.id);
    const row = await tx.unmatchedDeposit.findUniqueOrThrow({
      where: { id: depositId },
    });
    if (
      !depositMayBeCredited(row) ||
      (row.userId !== null && row.userId !== customerId)
    ) {
      throw conflict(NOT_WAITING);
    }
    if (await findDeposit(tx, verified.flw_ref)) {
      throw conflict('This payment is in a wallet already.');
    }
    const plan = await planChargeCredit(tx, verified, customerId);
    if (plan.outcome === 'not-creditable') {
      throw conflict(
        `This payment cannot be credited to this customer: ${plan.reason}.`,
      );
    }
    const credited = `${fiatString(plan.credited)} ${verified.currency}`;
    return {
      summary: `Credit ${credited} to customer ${plan.user.uid}`,
      changes: [
        { field: 'credited', before: null, after: credited },
        {
          field: 'fee',
          before: null,
          after: `${fiatString(plan.fee)} ${verified.currency}`,
        },
        {
          field: 'customer',
          before: row.userId === null ? null : plan.user.uid,
          after: plan.user.uid,
        },
        { field: 'reason', before: row.reason, after: null },
      ],
      snapshot: {
        charge: row.providerTransactionId,
        reason: row.reason,
        customerId,
        accountStatus: plan.user.accountStatus,
        currency: verified.currency,
        charged: plan.charged.toFixed(),
        credited: plan.credited.toFixed(),
      },
    };
  }

  private async run(
    tx: Prisma.TransactionClient,
    depositId: string,
    customerId: string,
    verified: FlutterWaveVerifiedTransaction,
    decision: Decision,
  ): Promise<Executed> {
    const result = await creditParkedCharge(tx, verified, {
      unmatchedDepositId: depositId,
      userId: customerId,
      resolvedBy: resolvedBy(decision),
      note: `Credited by proposal ${decision.proposalId}: ${decision.reason}`,
    });
    // inspect held every lock this rests on; nothing is kept if it is not so.
    if (result.outcome !== 'credited') throw conflict(NOT_WAITING);
    return {
      audit: {
        action: 'deposit.credited',
        resource: 'customer',
        resourceId: customerId,
        description: `Credited a parked deposit (${result.reference})`,
      },
      afterCommit: () =>
        bestEffort(
          this.logger,
          `Deposit notification for ${result.reference}`,
          () =>
            this.notifications.notify({
              kind: 'deposit.credited',
              userId: result.userId,
              fiatTransactionId: result.transactionId,
            }),
        ),
    };
  }
}

/** Why Flutterwave's answer lets the money go back. */
type Proof = 'FAILED' | 'NO_RECORD';

/** Returns a bank withdrawal that Flutterwave failed, or provably never received. The refund path of the reconciler. */
@Injectable()
export class ReturnWithdrawal implements ProposalHandler {
  private readonly logger = new Logger(ReturnWithdrawal.name);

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
    if (!row || !fiatMayBeReturned(row)) throw conflict(NOT_WAITING);
    const { proof, outcome } = await this.ask(row);
    return {
      resource: 'FIAT',
      resourceId: transactionId,
      input: { transactionId },
      customerId: row.userId,
      inspect: (tx) => this.inspect(tx, transactionId, proof),
      run: (tx) => this.run(tx, transactionId, outcome),
    };
  }

  private async ask(
    row: FiatTransaction,
  ): Promise<{ proof: Proof; outcome: FiatWithdrawalOutcome }> {
    const now = new Date();
    const view = await lookupPayout(this.flutterWave, row, now);
    switch (view.kind) {
      case 'found':
        if (!isTransferOf(row, view.record)) {
          throw conflict(
            'Flutterwave has a transfer for this withdrawal with another amount.',
          );
        }
        switch (view.record.status) {
          case 'FAILED':
            return {
              proof: 'FAILED',
              outcome: outcomeOfTransfer(view.record, 'failed'),
            };
          case 'SUCCESSFUL':
            throw conflict(
              'Flutterwave says it paid this withdrawal. Look again, and it will be completed.',
            );
          default:
            throw conflict('Flutterwave is still working on this withdrawal.');
        }
      case 'none': {
        const doubt =
          doubtFromRow(row, now, reconcileConfig()) ??
          (await doubtFromAccount(this.flutterWave, row).catch(() => {
            throw unclear();
          }));
        if (doubt) throw conflict(NOT_PROOF[doubt.kind]);
        return { proof: 'NO_RECORD', outcome: NEVER_RECEIVED };
      }
      case 'foreign':
        throw conflict(
          'The transfer we noted for this withdrawal belongs to another one.',
        );
      case 'unclear':
        this.logger.warn(`withdrawal ${row.id} not looked up: ${view.reason}`);
        throw unclear();
    }
  }

  private async inspect(
    tx: Prisma.TransactionClient,
    transactionId: string,
    proof: Proof,
  ): Promise<Inspection> {
    const row = await lockFiatRow(tx, transactionId);
    if (!fiatMayBeReturned(row)) throw conflict(NOT_WAITING);
    const total = `${fiatString(row.totalAmount)} ${row.currency}`;
    return {
      summary: `Return ${total} to the wallet for withdrawal ${row.reference}`,
      changes: [
        { field: 'status', before: row.status, after: 'FAILED' },
        { field: 'returned', before: null, after: total },
        { field: 'provider', before: null, after: proof },
      ],
      snapshot: {
        status: row.status,
        reason: row.reviewReason,
        amount: row.amount.toFixed(),
        total: row.totalAmount.toFixed(),
        currency: row.currency,
        transfer: row.providerTransactionId,
        proof,
      },
    };
  }

  private async run(
    tx: Prisma.TransactionClient,
    transactionId: string,
    outcome: FiatWithdrawalOutcome,
  ): Promise<Executed> {
    const row = await tx.fiatTransaction.findUniqueOrThrow({
      where: { id: transactionId },
    });
    if (!(await settleFiatWithdrawalIn(tx, row, outcome))) {
      throw conflict(NOT_WAITING);
    }
    await tx.fiatTransaction.update({
      where: { id: transactionId },
      data: { needsReview: false, reviewReason: null },
    });
    return {
      audit: {
        action: 'withdrawal.returned',
        resource: 'customer',
        resourceId: row.userId,
        description: `Returned a withdrawal to the wallet (${row.reference})`,
      },
      afterCommit: () =>
        announceFiatWithdrawal(
          { notifications: this.notifications, logger: this.logger },
          row,
          outcome.result,
        ),
    };
  }
}

const NOT_PROOF = {
  young:
    'It is too soon: Flutterwave may still receive this withdrawal. Wait until it is a day old.',
  'not-a-bank-transfer':
    'Only a bank withdrawal can be returned this way: Flutterwave does not list mobile money.',
  'account-unknown':
    'We do not know which Flutterwave account this was sent with, so "no record" proves nothing.',
  'account-changed':
    'This was sent with other Flutterwave keys than today’s, so "no record" proves nothing.',
} as const;

/** What CLOSE can take out of the queue. */
export const CLOSABLE_SOURCES = [
  'FIAT',
  'UNMATCHED_DEPOSIT',
  'MISSING_DEPOSIT',
] as const satisfies readonly ReviewSource[];

/**
 * Takes an item out of the queue. Moves no money and credits nothing. Three kinds of item, each only when nothing more can
 * come of it:
 * - FIAT: a bank transaction that has ended. An open one still holds money.
 * - UNMATCHED_DEPOSIT (B329): a bank deposit that can only go back to its payer, once it has: the refund's reference is asked
 *   for. The row stays as CLOSED_BY_STAFF, and the charge is credited by no later delivery: every one finds the row first
 *   (charge-deposit.ts, findParkedDeposit), and is logged.
 * - MISSING_DEPOSIT (B328): a listed crypto deposit without an id. The row stays, so the same item does not come back. Should
 *   the company give the deposit an id later, it is another item, and is credited then as any deposit is: nothing was paid
 *   out for this one. The deposit check says so in the log (WalletDepositCheckService.reportAfterClosing).
 */
@Injectable()
export class CloseReview implements ProposalHandler {
  constructor(private readonly prisma: PrismaService) {}

  async prepare(input: Prisma.JsonObject): Promise<PreparedAction> {
    const target = closingIn(input);
    return {
      resource: target.source,
      resourceId: target.id,
      input: { ...target },
      customerId: await this.customerOf(target),
      inspect: (tx) => this.inspect(tx, target),
      run: (tx, decision) => this.run(tx, target, decision),
    };
  }

  private async customerOf({ source, id }: Closing): Promise<string | null> {
    const query = { where: { id }, select: { userId: true } } as const;
    switch (source) {
      case 'FIAT':
        return (
          (await this.prisma.fiatTransaction.findUnique(query))?.userId ?? null
        );
      case 'UNMATCHED_DEPOSIT':
        return (
          (await this.prisma.unmatchedDeposit.findUnique(query))?.userId ?? null
        );
      case 'MISSING_DEPOSIT':
        return null;
    }
  }

  private async inspect(
    tx: Prisma.TransactionClient,
    target: Closing,
  ): Promise<Inspection> {
    switch (target.source) {
      case 'FIAT': {
        const row = await lockFiatRow(tx, target.id);
        if (!fiatMayBeClosed(row)) throw conflict(NOT_WAITING);
        return {
          summary: `Close the review of ${row.reference} without moving money`,
          changes: [
            { field: 'review', before: row.reviewReason, after: 'closed' },
          ],
          snapshot: {
            status: row.status,
            reason: row.reviewReason,
            total: row.totalAmount.toFixed(),
            currency: row.currency,
          },
        };
      }
      case 'UNMATCHED_DEPOSIT': {
        const row = await lockReturnedDeposit(tx, target.id);
        const paid = `${decimalString(row.amount)} ${row.currency}`;
        return {
          summary: `Close the deposit ${row.providerReference} of ${paid}: it was sent back to its payer`,
          changes: [
            { field: 'status', before: row.status, after: 'CLOSED_BY_STAFF' },
            {
              field: 'refundReference',
              before: null,
              after: target.refundReference,
            },
          ],
          snapshot: {
            status: row.status,
            reason: row.reason,
            amount: row.amount.toFixed(),
            currency: row.currency,
            customerId: row.userId,
          },
        };
      }
      case 'MISSING_DEPOSIT': {
        const row = await lockMissingDeposit(tx, target.id);
        return {
          summary: `Close a listed ${providerName(row.provider)} deposit that has no id. Nothing is credited`,
          changes: [
            { field: 'status', before: row.status, after: 'CLOSED_BY_STAFF' },
          ],
          snapshot: { status: row.status, item: row.providerTransactionId },
        };
      }
    }
  }

  /** `inspect` has just locked the row and seen that it may be closed. */
  private async run(
    tx: Prisma.TransactionClient,
    target: Closing,
    decision: Decision,
  ): Promise<Executed> {
    const { id } = target;
    const closed = (
      description: string,
      customerId: string | null,
    ): Executed => ({
      audit: {
        action: 'review.closed',
        resource: customerId === null ? 'review' : 'customer',
        resourceId: customerId ?? id,
        description,
      },
    });
    const now = new Date();
    switch (target.source) {
      case 'FIAT': {
        const row = await tx.fiatTransaction.update({
          where: { id },
          data: { needsReview: false, reviewReason: null },
        });
        return closed(
          `Closed the review of ${row.reference}. No money moved`,
          row.userId,
        );
      }
      case 'UNMATCHED_DEPOSIT': {
        const row = await tx.unmatchedDeposit.update({
          where: { id, status: UnmatchedDepositStatus.NEEDS_REVIEW },
          data: {
            status: UnmatchedDepositStatus.CLOSED_BY_STAFF,
            resolvedAt: now,
            resolvedBy: resolvedBy(decision),
            resolutionNote: `Sent back to the payer, refund ${target.refundReference}. Proposal ${decision.proposalId}: ${decision.reason}`,
          },
        });
        return closed(
          `Closed the deposit ${row.providerReference}, sent back to its payer (refund ${target.refundReference}). Nothing was credited`,
          row.userId,
        );
      }
      case 'MISSING_DEPOSIT':
        await tx.missingWalletDeposit.update({
          where: { id, status: MissingDepositStatus.NEEDS_REVIEW },
          data: {
            status: MissingDepositStatus.CLOSED_BY_STAFF,
            closedAt: now,
            nextLookAt: null,
            lastResult: CLOSED_WITHOUT_ID,
          },
        });
        return closed(
          'Closed a listed crypto deposit that has no id. Nothing was credited',
          null,
        );
    }
  }
}

type Closing =
  | { readonly source: 'FIAT' | 'MISSING_DEPOSIT'; readonly id: string }
  | {
      readonly source: 'UNMATCHED_DEPOSIT';
      readonly id: string;
      readonly refundReference: string;
    };

function closingIn(input: Prisma.JsonObject): Closing {
  // Proposed before there were three sources: bank transactions alone, under another name.
  if (input.source === undefined) {
    return { source: 'FIAT', id: idIn(input, 'transactionId') };
  }
  const id = idIn(input, 'id');
  const source = CLOSABLE_SOURCES.find((one) => one === input.source);
  switch (source) {
    case 'FIAT':
    case 'MISSING_DEPOSIT':
      return { source, id };
    case 'UNMATCHED_DEPOSIT':
      if (typeof input.refundReference !== 'string') {
        throw new Error("the proposal's input has no refundReference");
      }
      return { source, id, refundReference: input.refundReference };
    case undefined:
      throw new Error("the proposal's input has no usable source");
  }
}

/**
 * A deposit that can only go back to its payer, locked as the resolver contract on UnmatchedDeposit asks. Why it was parked is
 * checked again on what is so today: the account must still be closed, or the way it was paid still be one we do not take.
 * Were it not, the deposit might yet be credited, and closing it would lose somebody's money.
 */
async function lockReturnedDeposit(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<UnmatchedDeposit> {
  const seen = await tx.unmatchedDeposit.findUnique({ where: { id } });
  if (!seen || !depositMayBeClosed(seen)) throw conflict(NOT_WAITING);
  await lockCharge(tx, Number(seen.providerTransactionId));
  const row = await tx.unmatchedDeposit.findUniqueOrThrow({
    where: { id },
    include: { user: { select: { deletedAt: true } } },
  });
  if (!depositMayBeClosed(row)) throw conflict(NOT_WAITING);
  if (await findDeposit(tx, row.providerReference)) {
    throw conflict('This payment is in a wallet already.');
  }
  const isStillSo =
    row.reason === 'ACCOUNT_CLOSED'
      ? row.user !== null && row.user.deletedAt !== null
      : !isSupportedPaymentType(row.paymentType);
  if (!isStillSo) throw conflict('This deposit may still be credited.');
  return row;
}

async function lockMissingDeposit(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<MissingWalletDeposit> {
  await tx.$queryRaw`SELECT id FROM missing_wallet_deposits WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.missingWalletDeposit.findUnique({ where: { id } });
  if (!row || !missingDepositMayBeClosed(row)) throw conflict(NOT_WAITING);
  return row;
}

/** The row, locked and then read. Before any wallet lock, as settleFiatWithdrawalIn takes them. */
export async function lockFiatRow(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<FiatTransaction> {
  await tx.$queryRaw`SELECT id FROM fiat_transactions WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.fiatTransaction.findUnique({ where: { id } });
  if (!row) throw conflict(NOT_WAITING);
  return row;
}
