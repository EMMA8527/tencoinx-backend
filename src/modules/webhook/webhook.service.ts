import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationService } from '../../services/notification/notification.service';
import { FlutterWaveWebhookDTO } from './dto/webhook.dto';
import { OpenXSwitchWebhookEvent } from '../crypto/lib/types';
import { OpenXSwitchLib } from '../crypto/lib/openxswitchlib';
import { DojahService } from 'src/services/dojah/dojah.service';
import { FlutterWaveService } from '../../services/flutterwave/flutterwave.service';
import type { Prisma } from '@prisma/client';
import type {
  FlutterWaveChargeData,
  FlutterWaveVirtualAccountMetaData,
  FlutterWaveVerifiedTransaction,
  FlutterWaveTransferData,
} from '../../services/flutterwave/flutterwave.types';
import {
  PayTxMethod,
  PayTxStatus,
  PayTxType,
} from '../pay/constants/pay.enums';
import {
  DEPOSIT_METHODS,
  DepositMethodKey,
} from '../pay/constants/pay.constants';
import {
  addMoney,
  formatMoney,
  generateReference,
} from '../../utils/money.util';
import { logUserActivity, USER_ACTIVITY } from '../../utils/user-activity.util';

type FlutterWaveDepositUser = Prisma.UserGetPayload<{
  include: { profile: true };
}>;

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    @Inject('OpenXSwitchLib') private readonly openXSwitchLib: OpenXSwitchLib,
    private readonly dojahService: DojahService,
    private readonly flutterWaveService: FlutterWaveService,
  ) { }

  async handleFlutterWaveWebhook(payload: FlutterWaveWebhookDTO) {
    if (!payload || typeof payload !== 'object') {
      throw new BadRequestException(
        'Invalid webhook payload — send JSON body with event and data (Content-Type: application/json)',
      );
    }

    const event = payload.event?.trim();
    if (!event || !payload.data || typeof payload.data !== 'object') {
      throw new BadRequestException(
        'Invalid webhook payload — body must include event and data',
      );
    }

    const status = String(payload.data.status ?? 'unknown');
    this.logger.log(
      `[FlutterWave Webhook] event=${event} status=${status} flutterWaveId=${String(payload.data.id ?? payload.data.flw_ref ?? 'n/a')}`,
    );

    switch (event) {
      case 'charge.completed':
        return this.handleFlutterWaveChargeCompleted(
          payload.data,
          payload.meta_data,
        );

      case 'transfer.completed':
      case 'transfer.failed':
        return this.handleFlutterWaveTransferCompleted(
          payload.data as FlutterWaveTransferData,
        );

      default:
        this.logger.log(`[FlutterWave Webhook] ignored event=${event}`);
        return { message: 'Event ignored', event };
    }
  }

  private async handleFlutterWaveChargeCompleted(
    data: FlutterWaveChargeData,
    metaData?: FlutterWaveVirtualAccountMetaData,
  ) {

    const reference = data.flw_ref.trim();

    const existing = await this.prisma.fiatTransaction.findUnique({
      where: { reference: reference },
    });

    if (existing) {
      console.log({
        msg: "Transaction already confirmed"
      })
      return { transactionId: existing.id, alreadyProcessed: true };
    }

    // Verify Charge data
    const verified = await this.flutterWaveService.verifyTransaction(data.id);

    const method = this.getDepositMethod(data.payment_type);

    const email = data?.customer?.email?.trim().toLowerCase() || undefined;
    const accountNumber = metaData?.virtualaccountnumber?.trim() || undefined;

    if (!email && !accountNumber) {
      throw new BadRequestException(
        'FlutterWave charge must include a customer email or virtual account number',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { email },
      include: {
        profile: true,
        virtualAccounts: true
      },
    })

    if (!user) {
      throw new BadRequestException(
        'No TenCoinX user matches the FlutterWave customer email or virtual account',
      );
    }

    const currency = verified?.currency.trim().toUpperCase();

    if (user?.virtualAccounts?.length && user?.virtualAccounts?.[0].currencyCode?.toUpperCase() !== currency) {
      throw new BadRequestException(
        'FlutterWave transaction currency does not match the virtual account',
      );
    }

    if (user?.profile?.currencyCode && user?.profile.currencyCode.toUpperCase() !== currency) {
      throw new BadRequestException(
        'FlutterWave transaction currency does not match the user profile',
      );
    }

    const formattedAmount = formatMoney(verified.amount);
    const depositLabel = `${DEPOSIT_METHODS[method].label} deposit`;

    const result = await this.createFlutterWaveDeposit({
      data,
      metaData,
      verified,
      user,
      method,
      currency,
      reference,
      formattedAmount,
      depositLabel,
    });

    await this.notifications.notifyDepositCredited({
      userId: user.id,
      amount: formattedAmount,
      currency,
      reference,
      method: method === 'bank_transfer' ? 'bank' : 'mobile_money',
    });

    return {
      message: result.alreadyProcessed
        ? 'Deposit already processed'
        : 'Deposit credited',
      reference,
      transactionId: result.transactionId,
    };
  }

  private async createFlutterWaveDeposit(input: {
    data: FlutterWaveChargeData;
    metaData?: FlutterWaveVirtualAccountMetaData;
    verified: FlutterWaveVerifiedTransaction;
    user: FlutterWaveDepositUser;
    method: DepositMethodKey;
    currency: string;
    reference: string;
    formattedAmount: string;
    depositLabel: string;
  }) {

    const transactionGroupId = generateReference('TCX');

    const latestHistory = await this.prisma.fiatBalanceHistory.findFirst({
      where: { userId: input.user.id, currency: input.currency },
      orderBy: { createdAt: 'desc' },
    });

    const beforeBalance = latestHistory?.afterBalance ?? '0.00';
    const afterBalance = addMoney(beforeBalance, input.formattedAmount);

    const newTrxData: Prisma.FiatTransactionCreateInput = {
      reference: input.reference,
      user: {
        connect: {
          id: input.user.id,
        }
      },
      type: PayTxType.DEPOSIT,
      status: PayTxStatus.COMPLETED,
      method:
        input.method === 'mobile_money'
          ? PayTxMethod.MOBILE_MONEY
          : PayTxMethod.BANK_TRANSFER,
      amount: input.formattedAmount,
      totalAmount: input.formattedAmount,
      fee: '0.00',
      currency: input.currency,
      description: input.depositLabel,
      updateAt: new Date(),
      transactionGroupId,
      counterpartyLabel: '',
      provider: 'flutterWave',
      providerTransactionId: input.verified.flw_ref,
      providerReference: input.verified.tx_ref,
      processorResponse: input.data.processor_response,
      paymentType: input.data.payment_type,
      authorizationModel: input.data.auth_model,
      narration: input.data.narration,
      ipAddress: input.data.ip,
      deviceFingerprint: input.data.device_fingerprint,
      confirmed: true,
      confirmedAt: new Date(),
      customer: {
        id: input.user.id,
        firstName: input.user.firstName,
        lastName: input.user.lastName,
        otherName: input.user.otherName,
        userName: input.user.username,
      },
      metaData: {
        data: input.data,
        metaData: input.metaData
      } as any,
    };

    return this.prisma.$transaction(async (tx) => {

      const transaction = await tx.fiatTransaction.create({
        data: newTrxData
      });

      await tx.fiatBalanceHistory.create({
        data: {
          userId: input.user.id,
          amount: input.formattedAmount,
          rawAmount: input.formattedAmount,
          currency: input.currency,
          decimals: 2,
          beforeBalance,
          afterBalance,
          transactionSource: PayTxType.DEPOSIT,
          transactionId: transaction.id,
          transactionGroupId,
          description: input.depositLabel,
          metaData: {
            transactionId: transaction.id,
            transactionGroupId: input.reference,
          },
        },
      });

      await logUserActivity(tx, {
        userId: input.user.id,
        action: USER_ACTIVITY.FIAT_DEPOSIT_RECEIVED,
        description: `Deposit of ${input.formattedAmount} ${input.currency} received`,
        meta: {
          reference: input.reference,
          transactionId: transaction.id,
        },
      });

      return { transactionId: transaction.id, alreadyProcessed: false };

    });
  }

  private getDepositMethod(paymentType: string): DepositMethodKey {
    if (paymentType === 'bank_transfer' || paymentType === 'mobile_money') {
      return paymentType;
    }
    throw new BadRequestException(
      `Unsupported FlutterWave deposit payment type: ${paymentType}`,
    );
  }

  private async handleFlutterWaveTransferCompleted(
    data: FlutterWaveTransferData,
  ) {
    const reference = data.reference?.trim();
    if (!reference) {
      throw new BadRequestException(
        'FlutterWave transfer must include a reference',
      );
    }

    // Verify Transfer data
    let verified: FlutterWaveTransferData = data;
    try {
      verified = await this.flutterWaveService.getTransfer(data.id);
    } catch (error) {
      this.logger.warn(
        `Failed to verify transfer ${data.id} via FlutterWave API: ${error instanceof Error ? error.message : String(error)}. Using webhook payload data.`,
      );
      throw new BadRequestException(
        `Failed to verify transfer ${data.id} via FlutterWave API`,
      );
    }

    const existing = await this.prisma.fiatTransaction.findUnique({
      where: { reference },
    });

    if (!existing) {
      this.logger.warn(
        `[FlutterWave Webhook] No transaction found for transfer reference=${reference}`,
      );
      throw new BadRequestException(
        `No TenCoinX transaction matches the transfer reference: ${reference}`,
      );
    }

    if (existing.confirmed || existing.confirmedAt) {
      console.log({
        msg: 'Transaction already confirmed',
      });
      return { transactionId: existing.id, alreadyProcessed: true };
    }

    if (existing.status === PayTxStatus.FAILED) {
      console.log({
        msg: 'Transaction already marked as failed',
      });
      return { transactionId: existing.id, alreadyProcessed: true };
    }

    const transferStatus = String(verified.status ?? data.status).trim().toUpperCase();
    const isSuccessful = transferStatus === 'SUCCESSFUL';

    const result = await this.updateFlutterWaveTransfer({
      data,
      verified,
      existing,
      isSuccessful,
      reference,
    });

    if (isSuccessful) {
      await this.notifications.notifyWithdrawCompleted({
        userId: existing.userId,
        amount: existing.amount,
        currency: existing.currency,
        reference,
        method:
          existing.method === PayTxMethod.MOBILE_MONEY
            ? 'mobile_money'
            : 'bank_transfer',
      });
    } else {
      await this.notifications.notifyWithdrawFailed({
        userId: existing.userId,
        amount: existing.amount,
        currency: existing.currency,
        reference,
      });
    }

    return {
      message: result.message,
      reference,
      transactionId: result.transactionId,
    };
  }

  private async updateFlutterWaveTransfer(input: {
    data: FlutterWaveTransferData;
    verified: FlutterWaveTransferData;
    existing: Prisma.FiatTransactionGetPayload<{}>;
    isSuccessful: boolean;
    reference: string;
  }) {
    return this.prisma.$transaction(async (tx) => {

      if (input.isSuccessful) {

        const transaction = await tx.fiatTransaction.update({
          where: { id: input.existing.id },
          data: {
            status: PayTxStatus.COMPLETED,
            confirmed: true,
            confirmedAt: new Date(),
            providerReference: input.verified.reference ?? input.reference,
            processorResponse:
              input.verified.complete_message ??
              input.data.complete_message ??
              'Transaction was successful',
            narration: input.verified.narration ?? input.data.narration,
            requiresApproval: Boolean(
              input.verified.requires_approval ?? input.data.requires_approval,
            ),
            approved: Boolean(
              input.verified.is_approved ?? input.data.is_approved ?? true,
            ),
            updateAt: new Date(),
            metaData: input.verified as any,
          },
        });

        await logUserActivity(tx, {
          userId: input.existing.userId,
          action: USER_ACTIVITY.FIAT_WITHDRAWAL_COMPLETED,
          description: `Withdrawal of ${input.existing.amount} ${input.existing.currency} completed successfully`,
          meta: {
            reference: input.reference,
            transactionId: transaction.id,
          },
        });

        return {
          transactionId: transaction.id,
          alreadyProcessed: false,
          message: 'Withdrawal completed',
        };
      } else {

        // Transfer failed — refund debited total amount back to user
        const latestHistory = await tx.fiatBalanceHistory.findFirst({
          where: {
            userId: input.existing.userId,
            currency: input.existing.currency,
          },
          orderBy: { createdAt: 'desc' },
        });

        const beforeBalance = latestHistory?.afterBalance ?? '0.00';
        const afterBalance = addMoney(
          beforeBalance,
          input.existing.totalAmount,
        );

        const transaction = await tx.fiatTransaction.update({
          where: { id: input.existing.id },
          data: {
            status: PayTxStatus.FAILED,
            confirmed: false,
            confirmedAt: new Date(),
            processorResponse:
              input.verified.complete_message ??
              input.data.complete_message ??
              'Transaction failed',
            narration: input.verified.narration ?? input.data.narration,
            updateAt: new Date(),
            metaData: input.verified as any,
          },
        });

        await tx.fiatBalanceHistory.create({
          data: {
            userId: input.existing.userId,
            amount: input.existing.totalAmount,
            rawAmount: input.existing.totalAmount,
            currency: input.existing.currency,
            decimals: 2,
            beforeBalance,
            afterBalance,
            transactionSource: PayTxType.WITHDRAW,
            transactionId: transaction.id,
            transactionGroupId: input.existing.transactionGroupId,
            description: `Refund for failed ${input.existing.description || 'withdrawal'}`,
            metaData: {
              transactionId: transaction.id,
              transactionGroupId: input.reference,
              reason:
                input.verified.complete_message ??
                input.data.complete_message ??
                'Transfer failed',
            },
          },
        });

        await logUserActivity(tx, {
          userId: input.existing.userId,
          action: USER_ACTIVITY.FIAT_WITHDRAWAL_FAILED,
          description: `Withdrawal of ${input.existing.amount} ${input.existing.currency} failed: ${input.verified.complete_message ??
            input.data.complete_message ??
            'Transfer failed'
            }`,
          meta: {
            reference: input.reference,
            transactionId: transaction.id,
          },
        });

        return {
          transactionId: transaction.id,
          alreadyProcessed: false,
          message: 'Withdrawal failed and funds refunded',
        };
      }
    });
  }

  async handleCryptoWebhook(data: OpenXSwitchWebhookEvent) {
    return this.openXSwitchLib.handleWebhooks(
      this.prisma,
      this.logger,
      data,
      this.notifications,
    );
  }

  async handleDojahWebhook(payload: any, signature?: string) {
    return this.dojahService.handleWebhook(payload, signature);
  }
}
