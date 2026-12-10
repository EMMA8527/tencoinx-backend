import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma, UnmatchedDepositReason } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { DojahService } from '../../services/dojah/dojah.service';
import { FlutterWaveService } from '../../services/flutterwave/flutterwave.service';
import { NotificationService } from '../../services/notification/notification.service';
import { bestEffort } from '../../utils/best-effort.util';
import { fiatString, parseDecimal } from '../../utils/decimal.util';
import { generateReference } from '../../utils/money.util';
import { logUserActivity, USER_ACTIVITY } from '../../utils/user-activity.util';
import { handleOpenXSwitchWebhook } from '../crypto/lib/openxswitch-webhook';
import { CryptoBalanceRefreshProducer } from '../../queue/crypto-balance.producer';
import type { OpenXSwitchLib } from '../crypto/lib/openxswitchlib';
import {
  DEPOSIT_METHODS,
  DepositMethodKey,
} from '../pay/constants/pay.constants';
import {
  PayTxMethod,
  PayTxStatus,
  PayTxType,
} from '../pay/constants/pay.enums';
import { postFiatEntries } from '../pay/ledger/fiat-ledger';
import { applyVerifiedTransfer } from '../pay/ledger/fiat-withdrawal';
import { flagFiatForReview } from '../reconciliation/review';
import { classifyChargeStatus } from './charge-status';
import { depositAmounts } from './deposit-amounts';
import type { FlutterWaveVerifiedTransaction } from '../../services/flutterwave/flutterwave.types';
import type {
  DojahWebhook,
  FlutterWaveWebhook,
  OpenXSwitchWebhook,
} from './dto/webhook.dto';
import {
  isOurTransferReference,
  ourTransferReference,
} from '../../services/flutterwave/flutterwave-reference';

const FLUTTERWAVE = 'flutterWave';

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly dojahService: DojahService,
    private readonly flutterWaveService: FlutterWaveService,
    @Inject('OpenXSwitchLib') private readonly openXSwitch: OpenXSwitchLib,
    private readonly balanceRefresh: CryptoBalanceRefreshProducer,
  ) {}

  /** The body only says which record to fetch. Amount, currency, status, reference and owner come from the API. */
  async handleFlutterWaveWebhook({
    event,
    dataId,
    metaData,
  }: FlutterWaveWebhook) {
    // Events we do not act on are acknowledged, so Flutterwave stops sending them.
    // The transfer status is always fetched, so a transfer.failed event is handled the same way.
    const isTransfer =
      event === 'transfer.completed' || event === 'transfer.failed';
    if (event !== 'charge.completed' && !isTransfer) {
      this.logger.log(`[FlutterWave Webhook] ignored event=${event ?? 'none'}`);
      return { message: 'Event ignored', event };
    }

    if (!dataId) {
      throw new BadRequestException(
        'Invalid webhook payload — body must include data.id',
      );
    }

    this.logger.log(
      `[FlutterWave Webhook] event=${event} flutterWaveId=${dataId}`,
    );

    return isTransfer
      ? this.handleFlutterWaveTransfer(dataId)
      : this.handleFlutterWaveCharge(dataId, metaData);
  }

  private async handleFlutterWaveCharge(
    chargeId: string,
    metaData: Prisma.InputJsonObject | null,
  ) {
    const verified = await this.flutterWaveService.verifyTransaction(chargeId);
    const { flw_ref: reference, currency } = verified;

    if (String(verified.id) !== chargeId) {
      throw new BadRequestException(
        'FlutterWave returned a different charge than requested',
      );
    }

    switch (classifyChargeStatus(verified.status)) {
      case 'credit':
        break;
      case 'final-no-credit':
        this.logger.warn(
          `[FlutterWave Webhook] charge ${verified.id} not credited: status=${verified.status}`,
        );
        return { message: 'Charge is not successful', reference };
      case 'not-final':
        // M5: a 200 here would end Flutterwave's retries and the charge would never be looked at again.
        this.logger.warn(
          `[FlutterWave Webhook] charge ${verified.id} not final yet: status=${verified.status}; asking Flutterwave to retry`,
        );
        throw new ServiceUnavailableException(
          'FlutterWave reports this charge as not final yet; please retry',
        );
    }

    const existing = await this.findDeposit(reference);
    if (existing) return existing;
    // A parked deposit is never re-evaluated by a replay: a person decides (B37).
    const parked = await this.findParkedDeposit(verified.id);
    if (parked) return parked;

    const user = verified.customerEmail
      ? await this.prisma.user.findUnique({
          where: { email: verified.customerEmail },
          include: { profile: true, virtualAccounts: true },
        })
      : null;
    if (!user) {
      return this.parkDeposit(verified, 'UNKNOWN_CUSTOMER', null);
    }

    const currencyMatches =
      (!user.virtualAccounts.length ||
        user.virtualAccounts.some(
          (account) => account.currencyCode.toUpperCase() === currency,
        )) &&
      (!user.profile?.currencyCode ||
        user.profile.currencyCode.toUpperCase() === currency);
    if (!currencyMatches) {
      return this.parkDeposit(verified, 'CURRENCY_MISMATCH', user.id);
    }

    const method = this.depositMethod(verified.payment_type);
    if (!method) {
      return this.parkDeposit(verified, 'UNSUPPORTED_PAYMENT_TYPE', user.id);
    }

    // B28 (D-007): credit what reached us, amount_settled, never the amount the payer was charged.
    const amounts = depositAmounts(verified.amount, verified.amount_settled);
    if (!amounts.ok) {
      return this.parkDeposit(verified, amounts.reason, user.id);
    }
    const { credited: amount, charged, fee } = amounts;

    const description = `${DEPOSIT_METHODS[method].label} deposit`;
    const transactionGroupId = generateReference('TCX');
    let transactionId: string;

    try {
      transactionId = await this.prisma.$transaction(async (tx) => {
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
      // The unique reference stopped a duplicate delivered at the same moment.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const duplicate = await this.findDeposit(reference);
        if (duplicate) return duplicate;
      }
      throw error;
    }

    await bestEffort(this.logger, `Deposit notification for ${reference}`, () =>
      this.notifications.notify({
        kind: 'deposit.credited',
        userId: user.id,
        fiatTransactionId: transactionId,
      }),
    );

    return { message: 'Deposit credited', reference, transactionId };
  }

  private async findDeposit(reference: string) {
    const existing = await this.prisma.fiatTransaction.findUnique({
      where: { reference },
      select: { id: true },
    });
    return existing && { transactionId: existing.id, alreadyProcessed: true };
  }

  private depositMethod(
    paymentType: string | undefined,
  ): DepositMethodKey | null {
    return paymentType === 'bank_transfer' || paymentType === 'mobile_money'
      ? paymentType
      : null;
  }

  private async findParkedDeposit(chargeId: number) {
    const parked = await this.prisma.unmatchedDeposit.findUnique({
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
        message: 'Deposit held for review',
        unmatchedDepositId: parked.id,
        reason: parked.reason,
        alreadyProcessed: true,
      }
    );
  }

  /**
   * B37: a verified, successful charge we cannot credit goes to suspense, once per Flutterwave transaction, and the
   * webhook is answered 200 so Flutterwave stops retrying. Only verified facts are stored: the provider ids and amounts
   * exactly as sent, and the email only when no customer matched it (the person resolving needs it to find the payer).
   */
  private async parkDeposit(
    verified: FlutterWaveVerifiedTransaction,
    reason: UnmatchedDepositReason,
    userId: string | null,
  ) {
    const amount = parseDecimal(verified.amount);
    const amountSettled = parseDecimal(verified.amount_settled);
    if (!amount) {
      // verifyTransaction already refuses this; never store a guess.
      throw new BadRequestException(
        'FlutterWave returned an invalid charge amount',
      );
    }
    try {
      const row = await this.prisma.unmatchedDeposit.create({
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
      this.logger.error(
        `[FlutterWave Webhook] charge ${verified.id} held for review: reason=${reason} unmatchedDeposit=${row.id}`,
      );
      return {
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
        const parked = await this.findParkedDeposit(verified.id);
        if (parked) return parked;
      }
      throw error;
    }
  }

  private async handleFlutterWaveTransfer(transferId: string) {
    const verified = await this.flutterWaveService.getTransfer(transferId);
    const { reference } = verified;

    if (String(verified.id) !== transferId) {
      throw new BadRequestException(
        'FlutterWave returned a different transfer than requested',
      );
    }

    // Sandbox transfers carry `<ours>_PMCKDU_<n>` (B48); the same rule as the reconciler's.
    const withdrawal = await this.prisma.fiatTransaction.findUnique({
      where: { reference: ourTransferReference(reference) },
    });

    if (
      withdrawal?.type !== PayTxType.WITHDRAW ||
      !isOurTransferReference(reference, withdrawal.reference)
    ) {
      this.logger.warn(
        `[FlutterWave Webhook] No withdrawal found for transfer reference=${reference}`,
      );
      throw new BadRequestException(
        `No TenCoinX withdrawal matches the transfer reference: ${reference}`,
      );
    }

    const applied = await applyVerifiedTransfer(
      {
        prisma: this.prisma,
        notifications: this.notifications,
        logger: this.logger,
      },
      withdrawal,
      verified,
    );

    switch (applied.outcome) {
      case 'mismatch':
        throw new BadRequestException(
          'FlutterWave transfer does not match the withdrawal',
        );
      case 'open':
        this.logger.log(
          `[FlutterWave Webhook] transfer ${reference} still open: status=${applied.status}`,
        );
        return {
          message: 'Transfer is not final',
          reference,
          transactionId: withdrawal.id,
        };
      case 'already-closed':
        // B42: Flutterwave paid a withdrawal we had refunded. The customer has the money twice: a person must act.
        // L2: logged on every delivery, and the reason replaces any other the row was flagged with (review.ts).
        if (applied.paidAfterRefund) {
          const flagged = await flagFiatForReview(
            this.prisma,
            withdrawal.id,
            'paid-after-refund',
          );
          this.logger.error(
            `[FlutterWave Webhook] withdrawal=${withdrawal.id} paid after refund: ${flagged ? 'flagged for review' : 'already flagged paid-after-refund'}`,
          );
        }
        return { transactionId: withdrawal.id, alreadyProcessed: true };
      case 'settled':
        return {
          message:
            applied.result === 'completed'
              ? 'Withdrawal completed'
              : 'Withdrawal failed and funds refunded',
          reference,
          transactionId: withdrawal.id,
        };
      default: {
        const unreachable: never = applied;
        throw new Error(
          `Unhandled transfer outcome ${JSON.stringify(unreachable)}`,
        );
      }
    }
  }

  handleCryptoWebhook(event: OpenXSwitchWebhook) {
    return handleOpenXSwitchWebhook(
      {
        prisma: this.prisma,
        logger: this.logger,
        notifications: this.notifications,
        openXSwitch: this.openXSwitch,
        balanceRefresh: this.balanceRefresh,
      },
      event,
    );
  }

  handleDojahWebhook(event: DojahWebhook) {
    return this.dojahService.handleWebhook(event);
  }
}
