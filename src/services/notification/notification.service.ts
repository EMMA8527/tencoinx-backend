import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PayNotificationType } from '../../modules/pay/constants/pay.enums';

export type DispatchNotificationInput = {
  userId: string;
  type: PayNotificationType;
  title: string;
  body: string;
  metaData?: Record<string, unknown>;
  /** System alerts ignore user transaction toggle. Defaults to transaction. */
  channel?: 'transaction' | 'system';
};

@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);

  constructor(private readonly prisma: PrismaService) { }

  async dispatch(input: DispatchNotificationInput) {
    const channel = input.channel ?? 'transaction';

    if (channel === 'transaction') {
      const enabled = await this.isTransactionNotificationsEnabled(input.userId);
      if (!enabled) {
        this.logger.debug(
          `Skipped ${input.type} notification for user ${input.userId} (disabled in preferences)`,
        );
        return null;
      }
    }

    return this.prisma.notification.create({
      data: {
        userId: input.userId,
        type: input.type,
        title: input.title,
        body: input.body,
        metaData: (input.metaData ?? {}) as Prisma.InputJsonValue,
      },
    });
  }

  async notifyBuyCrypto(input: {
    userId: string;
    fiatAmount: string;
    fiatCurrency: string;
    cryptoAmount: string;
    cryptoCurrency: string;
    cryptoNetwork: string;
    reference: string;
  }) {
    return this.dispatch({
      userId: input.userId,
      type: PayNotificationType.GENERAL,
      title: 'Crypto purchase initiated',
      body: `Your purchase of ${input.cryptoAmount} ${input.cryptoCurrency} for ${input.fiatAmount} ${input.fiatCurrency} has been initiated.`,
      metaData: {
        event: 'crypto.buy.initiated',
        reference: input.reference,
        fiatAmount: input.fiatAmount,
        fiatCurrency: input.fiatCurrency,
        cryptoAmount: input.cryptoAmount,
        cryptoCurrency: input.cryptoCurrency,
        cryptoNetwork: input.cryptoNetwork,
      },
    });
  }

  async notifyDepositCrypto(input: {
    userId: string;
    amount: string;
    currency: string;
    network: string;
    reference: string;
  }) {
    return this.dispatch({
      userId: input.userId,
      type: PayNotificationType.GENERAL,
      title: 'Crypto deposit received',
      body: `Your deposit of ${input.amount} ${input.currency} on ${input.network} has been credited.`,
      metaData: {
        event: 'crypto.deposit.credited',
        reference: input.reference,
        amount: input.amount,
        currency: input.currency,
        network: input.network,
      },
    });
  }

  async notifyWithdrawCrypto(input: {
    userId: string;
    amount: string;
    currency: string;
    network: string;
    address: string;
    reference: string;
  }) {
    return this.dispatch({
      userId: input.userId,
      type: PayNotificationType.GENERAL,
      title: 'Crypto withdrawal initiated',
      body: `Your withdrawal of ${input.amount} ${input.currency} on ${input.network} is being processed.`,
      metaData: {
        event: 'crypto.withdraw.initiated',
        reference: input.reference,
        amount: input.amount,
        currency: input.currency,
        network: input.network,
        address: input.address,
      },
    });
  }

  async buyCryptoNotiification(input: Parameters<NotificationService['notifyBuyCrypto']>[0]) {
    return this.notifyBuyCrypto(input);
  }

  async buyCryptoNotification(input: Parameters<NotificationService['notifyBuyCrypto']>[0]) {
    return this.notifyBuyCrypto(input);
  }

  async depositCryptoNotification(input: Parameters<NotificationService['notifyDepositCrypto']>[0]) {
    return this.notifyDepositCrypto(input);
  }

  async withdrawCrypto(input: Parameters<NotificationService['notifyWithdrawCrypto']>[0]) {
    return this.notifyWithdrawCrypto(input);
  }

  async notifyDepositCredited(input: {
    userId: string;
    amount: string;
    currency: string;
    reference: string;
    method: 'bank' | 'mobile_money';
  }) {
    const type =
      input.method === 'mobile_money'
        ? PayNotificationType.GENERAL
        : PayNotificationType.DEPOSIT_BANK_TRANSFER;

    const methodLabel =
      input.method === 'mobile_money'
        ? 'Mobile money deposit'
        : 'Bank deposit';

    return this.dispatch({
      userId: input.userId,
      type,
      title: 'Deposit received',
      body: `Your ${methodLabel.toLowerCase()} of ${input.amount} ${input.currency} has been credited.`,
      metaData: {
        event: 'deposit.credited',
        reference: input.reference,
        amount: input.amount,
        currency: input.currency,
        method: input.method,
      },
    });
  }

  async notifyWithdrawInitiated(input: {
    userId: string;
    amount: string;
    currency: string;
    reference: string;
    method: 'bank_transfer' | 'mobile_money';
  }) {
    return this.dispatch({
      userId: input.userId,
      type:
        input.method === 'mobile_money'
          ? PayNotificationType.MOBILE_MONEY_WITHDRAW
          : PayNotificationType.WITHDRAW,
      title: 'Withdrawal initiated',
      body: `Your withdrawal of ${input.amount} ${input.currency} is being processed.`,
      metaData: {
        event: 'withdraw.initiated',
        reference: input.reference,
        amount: input.amount,
        method: input.method,
      },
    });
  }

  async notifyWithdrawCompleted(input: {
    userId: string;
    amount: string;
    currency: string;
    reference: string;
    method: 'bank_transfer' | 'mobile_money';
  }) {
    return this.dispatch({
      userId: input.userId,
      type:
        input.method === 'mobile_money'
          ? PayNotificationType.MOBILE_MONEY_WITHDRAW
          : PayNotificationType.WITHDRAW,
      title: 'Withdrawal completed',
      body: `Your withdrawal of ${input.amount} ${input.currency} has been sent.`,
      metaData: {
        event: 'withdraw.completed',
        reference: input.reference,
      },
    });
  }

  async notifyWithdrawFailed(input: {
    userId: string;
    amount: string;
    currency: string;
    reference: string;
  }) {
    return this.dispatch({
      userId: input.userId,
      type: PayNotificationType.WITHDRAW,
      title: 'Withdrawal failed',
      body: `Your withdrawal of ${input.amount} ${input.currency} could not be completed. Funds have been refunded.`,
      metaData: {
        event: 'withdraw.failed',
        reference: input.reference,
      },
    });
  }

  async notifyMoneySent(input: {
    userId: string;
    amount: string;
    currency: string;
    reference: string;
    counterpartyLabel: string;
  }) {
    return this.dispatch({
      userId: input.userId,
      type: PayNotificationType.GENERAL,
      title: 'Transfer sent',
      body: `You sent ${input.amount} ${input.currency} to ${input.counterpartyLabel}.`,
      metaData: {
        event: 'send.completed',
        reference: input.reference,
        amount: input.amount,
      },
    });
  }

  async notifyMoneyReceived(input: {
    userId: string;
    amount: string;
    currency: string;
    reference: string;
    counterpartyLabel: string;
  }) {
    return this.dispatch({
      userId: input.userId,
      type: PayNotificationType.GENERAL,
      title: 'Money received',
      body: `You received ${input.amount} ${input.currency} from ${input.counterpartyLabel}.`,
      metaData: {
        event: 'receive.completed',
        reference: input.reference,
        amount: input.amount,
      },
    });
  }

  async notifySystem(input: {
    userId: string;
    title: string;
    body: string;
    metaData?: Record<string, unknown>;
  }) {
    return this.dispatch({
      userId: input.userId,
      type: PayNotificationType.SYSTEM,
      title: input.title,
      body: input.body,
      metaData: input.metaData,
      channel: 'system',
    });
  }

  private async isTransactionNotificationsEnabled(userId: string) {
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { transactionNotificationEnable: true },
    });

    return profile?.transactionNotificationEnable ?? true;
  }
}
