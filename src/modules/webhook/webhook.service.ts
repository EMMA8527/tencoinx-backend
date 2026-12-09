import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { DojahService } from '../../services/dojah/dojah.service';
import { FlutterWaveService } from '../../services/flutterwave/flutterwave.service';
import { NotificationService } from '../../services/notification/notification.service';
import { bestEffort } from '../../utils/best-effort.util';
import { fiatString, parseFiat } from '../../utils/decimal.util';
import { generateReference } from '../../utils/money.util';
import { logUserActivity, USER_ACTIVITY } from '../../utils/user-activity.util';
import { handleOpenXSwitchWebhook } from '../crypto/lib/openxswitch-webhook';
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
import type {
  DojahWebhook,
  FlutterWaveWebhook,
  OpenXSwitchWebhook,
} from './dto/webhook.dto';
import {
  isOurTransferReference,
  ourTransferReference,
} from '../../services/flutterwave/flutterwave-reference';

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly dojahService: DojahService,
    private readonly flutterWaveService: FlutterWaveService,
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

    if (verified.status !== 'successful') {
      this.logger.warn(
        `[FlutterWave Webhook] charge ${verified.id} not credited: status=${verified.status}`,
      );
      return { message: 'Charge is not successful', reference };
    }

    const existing = await this.findDeposit(reference);
    if (existing) return existing;

    const method = this.getDepositMethod(verified.payment_type);
    const amount = parseFiat(verified.amount);
    if (!amount?.greaterThan(0)) {
      throw new BadRequestException(
        'FlutterWave returned an invalid charge amount',
      );
    }

    if (!verified.customerEmail) {
      throw new BadRequestException(
        'FlutterWave charge must include a customer email',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { email: verified.customerEmail },
      include: { profile: true, virtualAccounts: true },
    });

    if (!user) {
      throw new BadRequestException(
        'No TenCoinX user matches the FlutterWave customer email',
      );
    }

    if (
      user.virtualAccounts.length &&
      !user.virtualAccounts.some(
        (account) => account.currencyCode.toUpperCase() === currency,
      )
    ) {
      throw new BadRequestException(
        'FlutterWave transaction currency does not match the virtual account',
      );
    }

    if (
      user.profile?.currencyCode &&
      user.profile.currencyCode.toUpperCase() !== currency
    ) {
      throw new BadRequestException(
        'FlutterWave transaction currency does not match the user profile',
      );
    }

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
            amount,
            totalAmount: amount,
            fee: 0,
            currency,
            description,
            transactionGroupId,
            counterpartyLabel: '',
            provider: 'flutterWave',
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

  private getDepositMethod(paymentType: string | undefined): DepositMethodKey {
    if (paymentType === 'bank_transfer' || paymentType === 'mobile_money') {
      return paymentType;
    }
    throw new BadRequestException(
      `Unsupported FlutterWave deposit payment type: ${paymentType}`,
    );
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
      },
      event,
    );
  }

  handleDojahWebhook(event: DojahWebhook) {
    return this.dojahService.handleWebhook(event);
  }
}
