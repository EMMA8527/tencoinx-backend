import { BadRequestException, type Logger } from '@nestjs/common';
import {
  PendingChargeStatus,
  Prisma,
  type UnmatchedDepositReason,
  UnmatchedDepositStatus,
} from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { FlutterWaveVerifiedTransaction } from '../../services/flutterwave/flutterwave.types';
import type { NotificationService } from '../../services/notification/notification.service';
import { bestEffort } from '../../utils/best-effort.util';
import { fiatString, parseDecimal } from '../../utils/decimal.util';
import { generateReference } from '../../utils/money.util';
import { logUserActivity, USER_ACTIVITY } from '../../utils/user-activity.util';
import {
  DEPOSIT_METHODS,
  type DepositMethodKey,
} from '../pay/constants/pay.constants';
import {
  PayTxMethod,
  PayTxStatus,
  PayTxType,
} from '../pay/constants/pay.enums';
import { postFiatEntries } from '../pay/ledger/fiat-ledger';
import { depositAmounts } from './deposit-amounts';

export const FLUTTERWAVE = 'flutterWave';

export type ChargeDepositDeps = {
  prisma: PrismaService;
  notifications: NotificationService;
  logger: Logger;
};

/** What crediting a verified, successful charge did. The webhook answers with it; the requery closes its record by it. */
export type ChargeCreditResult =
  | {
      outcome: 'credited';
      message: 'Deposit credited';
      reference: string;
      transactionId: string;
    }
  | {
      outcome: 'already-credited';
      transactionId: string;
      alreadyProcessed: true;
    }
  | {
      outcome: 'parked';
      message: 'Deposit held for review';
      unmatchedDepositId: string;
      reason: UnmatchedDepositReason;
      alreadyProcessed?: true;
    };

/**
 * Credits a charge Flutterwave verified as successful, once (B5, B28, B37). The one path for the webhook and the charge
 * requery (B73), so a charge is credited the same way whoever settles it first.
 *
 * M2: one charge is decided once. Every delivery (and the requery) runs the whole decision in ONE transaction that first
 * takes the charge's lock (lockCharge), then re-reads the deposit and the parked row, then the customer, then parks or
 * credits. A second delivery waits for the first to commit and finds what it wrote, so one charge can never be both
 * credited and parked, however the account changes in between (deleted, email changed).
 *
 * A charge we cannot credit is parked once per Flutterwave transaction, and a parked charge is never re-evaluated: a
 * person decides. Every fact comes from `verified`, the API's answer. O(1) queries.
 */
export async function creditVerifiedCharge(
  { prisma, notifications, logger }: ChargeDepositDeps,
  verified: FlutterWaveVerifiedTransaction,
  metaData: Prisma.InputJsonObject | null,
): Promise<ChargeCreditResult> {
  let result: ChargeDecision;
  try {
    result = await prisma.$transaction((tx) =>
      decideCharge(tx, verified, metaData),
    );
  } catch (error) {
    // Defensive: the lock is per Flutterwave id while the deposit row is unique on flw_ref. Should Flutterwave ever
    // report one flw_ref under two ids, the unique index stops the second credit; answer with the first.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      const duplicate = await findDeposit(prisma, verified.flw_ref);
      if (duplicate) return duplicate;
    }
    throw error;
  }

  // After the commit only: a rolled-back decision is never logged or announced.
  switch (result.outcome) {
    case 'parked': {
      const { closedByStaff, ...answer } = result;
      if (closedByStaff) {
        // B329: staff said this money went back to its payer. It is never credited now, but somebody should know that
        // Flutterwave still calls the charge successful.
        logger.error(
          `[FlutterWave] charge ${verified.id} came again after staff closed it as sent back to its payer; nothing credited: unmatchedDeposit=${answer.unmatchedDepositId}`,
        );
      }
      if (!answer.alreadyProcessed) {
        logger.error(
          `[FlutterWave] charge ${verified.id} held for review: reason=${answer.reason} unmatchedDeposit=${answer.unmatchedDepositId}`,
        );
      }
      return answer;
    }
    case 'credited': {
      const { transactionId, reference } = result;
      await bestEffort(logger, `Deposit notification for ${reference}`, () =>
        notifications.notify({
          kind: 'deposit.credited',
          userId: result.userId,
          fiatTransactionId: transactionId,
        }),
      );
      return {
        outcome: 'credited',
        message: 'Deposit credited',
        reference,
        transactionId,
      };
    }
    case 'already-credited':
      return result;
    default: {
      const unreachable: never = result;
      throw new Error(
        `Unhandled charge outcome ${JSON.stringify(unreachable)}`,
      );
    }
  }
}

/**
 * Serializes every decision about one Flutterwave charge until the transaction ends (M2).
 *
 * Lock order, so no cycle is possible: `flw-charge:<id>` (here, always first) -> the customer's `users` row FOR SHARE ->
 * `fiat-wallet:<user>:<currency>` (lockFiatWallets, through postFiatEntries). Nothing else takes a `flw-charge:` lock, so
 * a holder of any other lock never waits for one. sendMoney takes `fiat-wallet:` then `users` FOR SHARE, the reverse of
 * this path's last two, which cannot deadlock: share locks do not conflict with each other, and no transaction that
 * locks a `users` row exclusively (account delete, profile writes, sign-in, username change) ever takes a `fiat-wallet:`
 * lock. The crypto wallet row lock (lockCryptoWallet) is never taken on this path.
 */
export async function lockCharge(
  tx: Prisma.TransactionClient,
  chargeId: number,
): Promise<void> {
  const key = `flw-charge:${chargeId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/** What one locked decision did; `credited` carries the owner for the notification sent after the commit. */
type ChargeDecision =
  | Extract<ChargeCreditResult, { outcome: 'already-credited' }>
  | (Extract<ChargeCreditResult, { outcome: 'parked' }> & {
      closedByStaff?: boolean;
    })
  | {
      outcome: 'credited';
      reference: string;
      transactionId: string;
      userId: string;
    };

/** The whole decision for one charge, under its lock. Call only from creditVerifiedCharge's transaction. */
async function decideCharge(
  tx: Prisma.TransactionClient,
  verified: FlutterWaveVerifiedTransaction,
  metaData: Prisma.InputJsonObject | null,
): Promise<ChargeDecision> {
  const { flw_ref: reference } = verified;
  await lockCharge(tx, verified.id);

  // Read under the lock: whatever an earlier delivery decided is committed and visible now (READ COMMITTED).
  const existing = await findDeposit(tx, reference);
  if (existing) return existing;
  const parked = await findParkedDeposit(tx, verified.id);
  if (parked) return parked;

  const found = verified.customerEmail
    ? await tx.user.findUnique({
        where: { email: verified.customerEmail },
        select: { id: true },
      })
    : null;
  if (!found) {
    return parkDeposit(tx, verified, 'UNKNOWN_CUSTOMER', null);
  }
  const credit = await creditChargeTo(tx, verified, found.id, metaData);
  return credit.outcome === 'not-creditable'
    ? parkDeposit(tx, verified, credit.reason, found.id)
    : credit;
}

type CreditedCharge = Extract<ChargeDecision, { outcome: 'credited' }>;
type NotCreditable = {
  outcome: 'not-creditable';
  reason: Exclude<UnmatchedDepositReason, 'UNKNOWN_CUSTOMER'>;
};
type ChargeCreditPlan = {
  outcome: 'creditable';
  user: Prisma.UserGetPayload<{
    include: { profile: true; virtualAccounts: true };
  }>;
  method: DepositMethodKey;
  /** What reaches the wallet. */
  credited: Prisma.Decimal;
  charged: Prisma.Decimal;
  fee: Prisma.Decimal;
};

/**
 * Whether a verified, successful charge may be credited to one customer, and what exactly: every rule is here, for the
 * webhook, the requery and a parked deposit that admins credit alike. Holds the account open until the transaction ends;
 * writes nothing. The caller holds the charge's lock and has found no deposit for it.
 */
export async function planChargeCredit(
  tx: Prisma.TransactionClient,
  verified: FlutterWaveVerifiedTransaction,
  userId: string,
): Promise<ChargeCreditPlan | NotCreditable> {
  const { currency } = verified;
  // The share lock makes a soft delete wait for this transaction (or this wait for it), so the account cannot close
  // between this check and the credit. The customer is read after it, so the read is current.
  const open = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE id = ${userId}::uuid AND deleted_at IS NULL FOR SHARE`;
  if (open.length === 0) {
    // The money is the customer's, but a deleted account cannot use its wallet: a person returns it.
    return { outcome: 'not-creditable', reason: 'ACCOUNT_CLOSED' };
  }
  const user = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    include: { profile: true, virtualAccounts: true },
  });

  const currencyMatches =
    (!user.virtualAccounts.length ||
      user.virtualAccounts.some(
        (account) => account.currencyCode.toUpperCase() === currency,
      )) &&
    (!user.profile?.currencyCode ||
      user.profile.currencyCode.toUpperCase() === currency);
  if (!currencyMatches) {
    return { outcome: 'not-creditable', reason: 'CURRENCY_MISMATCH' };
  }

  const method = depositMethod(verified.payment_type);
  if (!method) {
    return { outcome: 'not-creditable', reason: 'UNSUPPORTED_PAYMENT_TYPE' };
  }

  // B28 (D-007): credit what reached us, amount_settled, never the amount the payer was charged.
  const amounts = depositAmounts(verified.amount, verified.amount_settled);
  if (!amounts.ok) {
    return { outcome: 'not-creditable', reason: amounts.reason };
  }
  const { credited, charged, fee } = amounts;
  return { outcome: 'creditable', user, method, credited, charged, fee };
}

/** Credits a charge to one customer by planChargeCredit, or says why it cannot be and writes nothing. */
async function creditChargeTo(
  tx: Prisma.TransactionClient,
  verified: FlutterWaveVerifiedTransaction,
  userId: string,
  metaData: Prisma.InputJsonObject | null,
): Promise<CreditedCharge | NotCreditable> {
  const plan = await planChargeCredit(tx, verified, userId);
  if (plan.outcome === 'not-creditable') return plan;
  const { user, method, credited: amount, charged, fee } = plan;
  const { flw_ref: reference, currency } = verified;

  const description = `${DEPOSIT_METHODS[method].label} deposit`;
  const transactionGroupId = generateReference('TCX');

  const transaction = await tx.fiatTransaction.create({
    data: {
      reference,
      userId: user.id,
      type: PayTxType.DEPOSIT,
      status: PayTxStatus.COMPLETED,
      method:
        method === 'mobile_money'
          ? PayTxMethod.MOBILE_MONEY
          : PayTxMethod.BANK_TRANSFER,
      // L4: amount + fee = totalAmount, as on every fiat row. amount is what the wallet was credited (B28);
      // totalAmount is what the payer was charged; fee is Flutterwave's share.
      amount,
      totalAmount: charged,
      fee,
      currency,
      description,
      transactionGroupId,
      counterpartyLabel: '',
      provider: FLUTTERWAVE,
      providerTransactionId: reference,
      providerReference: verified.tx_ref,
      processorResponse: verified.processor_response,
      paymentType: verified.payment_type,
      authorizationModel: verified.auth_model,
      narration: verified.narration,
      ipAddress: verified.ip,
      deviceFingerprint: verified.device_fingerprint,
      confirmed: true,
      confirmedAt: new Date(),
      customer: {
        id: user.id,
        firstName: user.firstName,
        lastName: user.lastName,
        otherName: user.otherName,
        userName: user.username,
      },
      // metaData (who sent the bank transfer) is only in the webhook body: shown to support, never acted on.
      metaData: {
        data: verified.raw,
        ...(metaData ? { metaData } : {}),
      },
    },
  });

  await postFiatEntries(tx, [
    {
      userId: user.id,
      currency,
      direction: 'credit',
      amount,
      source: PayTxType.DEPOSIT,
      transactionId: transaction.id,
      transactionGroupId,
      reference,
      description,
    },
  ]);

  await logUserActivity(tx, {
    userId: user.id,
    action: USER_ACTIVITY.FIAT_DEPOSIT_RECEIVED,
    description: `Deposit of ${fiatString(amount)} ${currency} received`,
    meta: { reference, transactionId: transaction.id },
  });

  return {
    outcome: 'credited',
    reference,
    transactionId: transaction.id,
    userId: user.id,
  };
}

/** What crediting a parked deposit did. Anything but `credited` wrote nothing that may be kept: roll back. */
export type ParkedChargeCredit =
  | CreditedCharge
  /** The charge is in a wallet already. */
  | { outcome: 'already-credited' }
  /** Somebody resolved the row first. */
  | { outcome: 'already-resolved' }
  | { outcome: 'not-creditable'; reason: UnmatchedDepositReason };

/**
 * Credits a deposit that was parked (B37), to the customer two admins chose. The resolver contract on UnmatchedDeposit in
 * the schema, in its order: the charge's lock; the row claimed with its status guard; exactly one row, or nothing; then the
 * credit, by the same rules as any other charge (creditChargeTo), in the same transaction. O(1) queries.
 *
 * The caller has checked that `verified` is this row's charge and that Flutterwave says it was successful, rolls back
 * unless the answer is `credited`, and sends the deposit notification after the commit.
 */
export async function creditParkedCharge(
  tx: Prisma.TransactionClient,
  verified: FlutterWaveVerifiedTransaction,
  {
    unmatchedDepositId,
    userId,
    resolvedBy,
    note,
  }: {
    unmatchedDepositId: string;
    userId: string;
    resolvedBy: string;
    note: string;
  },
): Promise<ParkedChargeCredit> {
  await lockCharge(tx, verified.id);
  if (await findDeposit(tx, verified.flw_ref)) {
    return { outcome: 'already-credited' };
  }
  const { count } = await tx.unmatchedDeposit.updateMany({
    where: {
      id: unmatchedDepositId,
      provider: FLUTTERWAVE,
      providerTransactionId: String(verified.id),
      status: UnmatchedDepositStatus.NEEDS_REVIEW,
    },
    data: {
      status: UnmatchedDepositStatus.RESOLVED,
      resolvedAt: new Date(),
      resolvedBy,
      resolutionNote: note,
    },
  });
  if (count !== 1) return { outcome: 'already-resolved' };
  return creditChargeTo(tx, verified, userId, null);
}

type DepositReader = Pick<Prisma.TransactionClient, 'fiatTransaction'>;
type ParkedReader = Pick<Prisma.TransactionClient, 'unmatchedDeposit'>;

export async function findDeposit(
  db: DepositReader,
  reference: string,
): Promise<Extract<
  ChargeCreditResult,
  { outcome: 'already-credited' }
> | null> {
  const existing = await db.fiatTransaction.findUnique({
    where: { reference },
    select: { id: true },
  });
  return (
    existing && {
      outcome: 'already-credited',
      transactionId: existing.id,
      alreadyProcessed: true,
    }
  );
}

/** Whether money paid this way can be credited at all. A charge parked as UNSUPPORTED_PAYMENT_TYPE was not, then. */
export const isSupportedPaymentType = (paymentType: string | null): boolean =>
  depositMethod(paymentType ?? undefined) !== null;

function depositMethod(
  paymentType: string | undefined,
): DepositMethodKey | null {
  return paymentType === 'bank_transfer' || paymentType === 'mobile_money'
    ? paymentType
    : null;
}

async function findParkedDeposit(
  db: ParkedReader,
  chargeId: number,
): Promise<Extract<ChargeDecision, { closedByStaff?: boolean }> | null> {
  const parked = await db.unmatchedDeposit.findUnique({
    where: {
      provider_providerTransactionId: {
        provider: FLUTTERWAVE,
        providerTransactionId: String(chargeId),
      },
    },
    select: { id: true, reason: true, status: true },
  });
  return (
    parked && {
      outcome: 'parked',
      message: 'Deposit held for review',
      unmatchedDepositId: parked.id,
      reason: parked.reason,
      alreadyProcessed: true,
      closedByStaff: parked.status === UnmatchedDepositStatus.CLOSED_BY_STAFF,
    }
  );
}

/**
 * B37: a verified, successful charge we cannot credit goes to suspense, once per Flutterwave transaction. Only verified
 * facts are stored: the provider ids and amounts exactly as sent, and the email only when no customer matched it (the
 * person resolving needs it to find the payer). Runs under the charge lock, after findParkedDeposit found nothing, so the
 * insert cannot collide with another delivery's.
 */
async function parkDeposit(
  tx: ParkedReader,
  verified: FlutterWaveVerifiedTransaction,
  reason: UnmatchedDepositReason,
  userId: string | null,
): Promise<Extract<ChargeCreditResult, { outcome: 'parked' }>> {
  const amount = parseDecimal(verified.amount);
  const amountSettled = parseDecimal(verified.amount_settled);
  if (!amount) {
    // verifyTransaction already refuses this; never store a guess.
    throw new BadRequestException(
      'FlutterWave returned an invalid charge amount',
    );
  }
  const row = await tx.unmatchedDeposit.create({
    data: {
      provider: FLUTTERWAVE,
      providerTransactionId: String(verified.id),
      providerReference: verified.flw_ref,
      txRef: verified.tx_ref,
      amount,
      amountSettled,
      currency: verified.currency,
      paymentType: verified.payment_type ?? null,
      reason,
      userId,
      customerEmail:
        reason === 'UNKNOWN_CUSTOMER' ? (verified.customerEmail ?? null) : null,
    },
    select: { id: true },
  });
  return {
    outcome: 'parked',
    message: 'Deposit held for review',
    unmatchedDepositId: row.id,
    reason,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// B73 / B78: charges seen but not final yet
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Records (or refreshes) a charge we were told about but could not settle: the verify said it is not final, or the verify
 * call itself failed. Idempotent: one row per Flutterwave charge; a closed row is never reopened. O(1).
 */
export async function recordPendingCharge(
  prisma: Pick<PrismaService, 'pendingCharge'>,
  chargeId: string,
  lastProviderStatus: string,
): Promise<void> {
  const key = { provider: FLUTTERWAVE, providerTransactionId: chargeId };
  // Insert-or-nothing, then refresh only an OPEN row: an upsert would also rewrite a closed record's last status.
  const { count } = await prisma.pendingCharge.createMany({
    data: [{ ...key, lastProviderStatus }],
    skipDuplicates: true,
  });
  if (count === 1) return;
  // Only what we last saw; status, attempts and schedule belong to the requery.
  await prisma.pendingCharge.updateMany({
    where: { ...key, status: PendingChargeStatus.OPEN },
    data: { lastProviderStatus },
  });
}

/**
 * Closes the open (or review-flagged) record for a charge, if there is one: claim-once, so the webhook and the requery closing it at the same
 * moment write it once. True when this call closed it.
 */
export async function closePendingCharge(
  prisma: Pick<PrismaService, 'pendingCharge'>,
  chargeId: string,
  status: Exclude<PendingChargeStatus, 'OPEN'>,
  lastProviderStatus: string,
  reviewReason: string | null = null,
): Promise<boolean> {
  const { count } = await prisma.pendingCharge.updateMany({
    where: {
      provider: FLUTTERWAVE,
      providerTransactionId: chargeId,
      // A record sent to a person after too many looks is settled too once the verified charge is final: the reviewer
      // then sees what happened instead of a charge that looks still open.
      status: {
        in: [PendingChargeStatus.OPEN, PendingChargeStatus.NEEDS_REVIEW],
      },
    },
    data: { status, lastProviderStatus, reviewReason, closedAt: new Date() },
  });
  return count === 1;
}

/** The record's final status for what crediting did. */
export function pendingChargeStatusFor(
  result: ChargeCreditResult,
): Exclude<PendingChargeStatus, 'OPEN' | 'FAILED' | 'NEEDS_REVIEW'> {
  return result.outcome === 'parked'
    ? PendingChargeStatus.PARKED
    : PendingChargeStatus.CREDITED;
}
