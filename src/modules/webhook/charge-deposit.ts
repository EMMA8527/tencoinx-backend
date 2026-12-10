import { BadRequestException, type Logger } from '@nestjs/common';
import {
  PendingChargeStatus,
  Prisma,
  type UnmatchedDepositReason,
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
 * Claim-once: the deposit row's reference (flw_ref) is unique, so two callers at the same moment write one row and the
 * other finds it. A charge we cannot credit is parked once per Flutterwave transaction, and a parked charge is never
 * re-evaluated: a person decides. Every fact comes from `verified`, the API's answer. O(1) queries.
 */
export async function creditVerifiedCharge(
  { prisma, notifications, logger }: ChargeDepositDeps,
  verified: FlutterWaveVerifiedTransaction,
  metaData: Prisma.InputJsonObject | null,
): Promise<ChargeCreditResult> {
  const { flw_ref: reference, currency } = verified;

  const existing = await findDeposit(prisma, reference);
  if (existing) return existing;
  const parked = await findParkedDeposit(prisma, verified.id);
  if (parked) return parked;

  const user = verified.customerEmail
    ? await prisma.user.findUnique({
        where: { email: verified.customerEmail },
        include: { profile: true, virtualAccounts: true },
      })
    : null;
  if (!user) {
    return parkDeposit({ prisma, logger }, verified, 'UNKNOWN_CUSTOMER', null);
  }
  // The money is the customer's, but a deleted account cannot use its wallet: a person returns it.
  if (user.deletedAt) {
    return parkDeposit({ prisma, logger }, verified, 'ACCOUNT_CLOSED', user.id);
  }

  const currencyMatches =
    (!user.virtualAccounts.length ||
      user.virtualAccounts.some(
        (account) => account.currencyCode.toUpperCase() === currency,
      )) &&
    (!user.profile?.currencyCode ||
      user.profile.currencyCode.toUpperCase() === currency);
  if (!currencyMatches) {
    return parkDeposit(
      { prisma, logger },
      verified,
      'CURRENCY_MISMATCH',
      user.id,
    );
  }

  const method = depositMethod(verified.payment_type);
  if (!method) {
    return parkDeposit(
      { prisma, logger },
      verified,
      'UNSUPPORTED_PAYMENT_TYPE',
      user.id,
    );
  }

  // B28 (D-007): credit what reached us, amount_settled, never the amount the payer was charged.
  const amounts = depositAmounts(verified.amount, verified.amount_settled);
  if (!amounts.ok) {
    return parkDeposit({ prisma, logger }, verified, amounts.reason, user.id);
  }
  const { credited: amount, charged, fee } = amounts;

  const description = `${DEPOSIT_METHODS[method].label} deposit`;
  const transactionGroupId = generateReference('TCX');
  let transactionId: string;

  try {
    transactionId = await prisma.$transaction(async (tx) => {
      // A soft delete committed after the read above: re-read under the row lock, so a deposit never lands on an
      // account closed in between (the delete's UPDATE waits for this share lock, or this waits for it).
      const open = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM users WHERE id = ${user.id}::uuid AND deleted_at IS NULL FOR SHARE`;
      if (open.length === 0) throw new AccountClosedDuringDeposit();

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

      return transaction.id;
    });
  } catch (error) {
    if (error instanceof AccountClosedDuringDeposit) {
      return parkDeposit(
        { prisma, logger },
        verified,
        'ACCOUNT_CLOSED',
        user.id,
      );
    }
    // The unique reference stopped a duplicate delivered at the same moment.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      const duplicate = await findDeposit(prisma, reference);
      if (duplicate) return duplicate;
    }
    throw error;
  }

  await bestEffort(logger, `Deposit notification for ${reference}`, () =>
    notifications.notify({
      kind: 'deposit.credited',
      userId: user.id,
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

class AccountClosedDuringDeposit extends Error {}

async function findDeposit(
  prisma: PrismaService,
  reference: string,
): Promise<ChargeCreditResult | null> {
  const existing = await prisma.fiatTransaction.findUnique({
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

function depositMethod(
  paymentType: string | undefined,
): DepositMethodKey | null {
  return paymentType === 'bank_transfer' || paymentType === 'mobile_money'
    ? paymentType
    : null;
}

async function findParkedDeposit(
  prisma: PrismaService,
  chargeId: number,
): Promise<ChargeCreditResult | null> {
  const parked = await prisma.unmatchedDeposit.findUnique({
    where: {
      provider_providerTransactionId: {
        provider: FLUTTERWAVE,
        providerTransactionId: String(chargeId),
      },
    },
    select: { id: true, reason: true },
  });
  return (
    parked && {
      outcome: 'parked',
      message: 'Deposit held for review',
      unmatchedDepositId: parked.id,
      reason: parked.reason,
      alreadyProcessed: true,
    }
  );
}

/**
 * B37: a verified, successful charge we cannot credit goes to suspense, once per Flutterwave transaction. Only verified
 * facts are stored: the provider ids and amounts exactly as sent, and the email only when no customer matched it (the
 * person resolving needs it to find the payer).
 */
async function parkDeposit(
  { prisma, logger }: Pick<ChargeDepositDeps, 'prisma' | 'logger'>,
  verified: FlutterWaveVerifiedTransaction,
  reason: UnmatchedDepositReason,
  userId: string | null,
): Promise<ChargeCreditResult> {
  const amount = parseDecimal(verified.amount);
  const amountSettled = parseDecimal(verified.amount_settled);
  if (!amount) {
    // verifyTransaction already refuses this; never store a guess.
    throw new BadRequestException(
      'FlutterWave returned an invalid charge amount',
    );
  }
  try {
    const row = await prisma.unmatchedDeposit.create({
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
          reason === 'UNKNOWN_CUSTOMER'
            ? (verified.customerEmail ?? null)
            : null,
      },
      select: { id: true },
    });
    logger.error(
      `[FlutterWave] charge ${verified.id} held for review: reason=${reason} unmatchedDeposit=${row.id}`,
    );
    return {
      outcome: 'parked',
      message: 'Deposit held for review',
      unmatchedDepositId: row.id,
      reason,
    };
  } catch (error) {
    // The same charge delivered twice at once: the first one parked it.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      const parked = await findParkedDeposit(prisma, verified.id);
      if (parked) return parked;
    }
    throw error;
  }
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
