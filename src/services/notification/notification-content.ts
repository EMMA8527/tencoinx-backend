import type {
  CryptoTradeTransaction,
  CryptoTransaction,
  FiatBalanceHistory,
  FiatTransaction,
} from '@prisma/client';
import { PaymentMethodType } from '@prisma/client';
import {
  PayNotificationType,
  PayTxMethod,
} from '../../modules/pay/constants/pay.enums';
import { SUPPORT_EMAIL } from '../../common/constants/general';
import { PIN_RESET_WITHDRAW_LOCK_HOURS } from '../../modules/pay/constants/pay.constants';
import { decimalString, fiatString } from '../../utils/decimal.util';
import { formatUserName } from '../../utils/user-name.util';
import type {
  CryptoNotificationKind,
  FiatNotificationKind,
  SecurityNotificationKind,
  TradeNotificationKind,
} from './notification.event';

/**
 * What a notification says, built from the record it is about. The in-app title, body and metaData are exactly what the
 * NotificationService.notify* methods wrote before D-005, so the app's notification list is unchanged.
 *
 * `push` is the lock-screen text. It never carries a balance, and drops the other party's name and the crypto address,
 * which the in-app body or metaData have but a lock screen should not show.
 */
export type NotificationContent = {
  type: PayNotificationType;
  title: string;
  body: string;
  metaData: Record<string, string>;
  push: { title: string; body: string };
};

/** The other member in a send, as needed for the label "@username" or their full name. */
export type Counterparty = {
  username: string | null;
  firstName: string;
  lastName: string;
  otherName: string | null;
};

function memberLabel(member: Counterparty | null): string {
  if (!member) return 'a TenCoinX member';
  return member.username ? `@${member.username}` : formatUserName(member);
}

function sameForPush(title: string, body: string): NotificationContent['push'] {
  return { title, body };
}

export function fiatNotificationContent(
  kind: FiatNotificationKind,
  tx: FiatTransaction,
  counterparty: Counterparty | null,
): NotificationContent {
  const amount = fiatString(tx.amount);
  const { currency, reference } = tx;
  const mobileMoney = tx.method === PayTxMethod.MOBILE_MONEY;

  switch (kind) {
    case 'deposit.credited': {
      const title = 'Deposit received';
      const body = `Your ${mobileMoney ? 'mobile money deposit' : 'bank deposit'} of ${amount} ${currency} has been credited.`;
      return {
        type: mobileMoney
          ? PayNotificationType.GENERAL
          : PayNotificationType.DEPOSIT_BANK_TRANSFER,
        title,
        body,
        metaData: {
          event: kind,
          reference,
          amount,
          currency,
          method: mobileMoney ? 'mobile_money' : 'bank',
        },
        push: sameForPush(title, body),
      };
    }
    case 'withdraw.initiated': {
      const title = 'Withdrawal initiated';
      const body = `Your withdrawal of ${amount} ${currency} is being processed.`;
      return {
        type: mobileMoney
          ? PayNotificationType.MOBILE_MONEY_WITHDRAW
          : PayNotificationType.WITHDRAW,
        title,
        body,
        metaData: {
          event: kind,
          reference,
          amount,
          method: mobileMoney ? 'mobile_money' : 'bank_transfer',
        },
        push: sameForPush(title, body),
      };
    }
    case 'withdraw.completed': {
      const title = 'Withdrawal completed';
      const body = `Your withdrawal of ${amount} ${currency} has been sent.`;
      return {
        type: mobileMoney
          ? PayNotificationType.MOBILE_MONEY_WITHDRAW
          : PayNotificationType.WITHDRAW,
        title,
        body,
        metaData: { event: kind, reference },
        push: sameForPush(title, body),
      };
    }
    case 'withdraw.failed': {
      const title = 'Withdrawal failed';
      const body = `Your withdrawal of ${amount} ${currency} could not be completed. Funds have been refunded.`;
      return {
        type: PayNotificationType.WITHDRAW,
        title,
        body,
        metaData: { event: kind, reference },
        push: sameForPush(title, body),
      };
    }
    case 'send.completed': {
      const title = 'Transfer sent';
      return {
        type: PayNotificationType.GENERAL,
        title,
        body: `You sent ${amount} ${currency} to ${memberLabel(counterparty)}.`,
        metaData: { event: kind, reference, amount },
        push: { title, body: `You sent ${amount} ${currency}.` },
      };
    }
    case 'receive.completed': {
      const title = 'Money received';
      return {
        type: PayNotificationType.GENERAL,
        title,
        body: `You received ${amount} ${currency} from ${memberLabel(counterparty)}.`,
        metaData: { event: kind, reference, amount },
        push: { title, body: `You received ${amount} ${currency}.` },
      };
    }
    default: {
      const unreachable: never = kind;
      throw new Error(`Unhandled fiat notification ${String(unreachable)}`);
    }
  }
}

export function cryptoNotificationContent(
  kind: CryptoNotificationKind,
  tx: CryptoTransaction,
): NotificationContent {
  const amount = decimalString(tx.amount);
  const currency = tx.tokenSymbol;
  const network = tx.blockchain;
  const { reference } = tx;
  const facts = { reference, amount, currency, network };

  switch (kind) {
    case 'crypto.deposit.credited': {
      const title = 'Crypto deposit received';
      const body = `Your deposit of ${amount} ${currency} on ${network} has been credited.`;
      return {
        type: PayNotificationType.GENERAL,
        title,
        body,
        metaData: { event: kind, ...facts },
        push: sameForPush(title, body),
      };
    }
    case 'crypto.withdraw.initiated': {
      const title = 'Crypto withdrawal initiated';
      const body = `Your withdrawal of ${amount} ${currency} on ${network} is being processed.`;
      return {
        type: PayNotificationType.GENERAL,
        title,
        body,
        metaData: { event: kind, ...facts, address: tx.toAddress ?? '' },
        push: sameForPush(title, body),
      };
    }
    case 'crypto.withdraw.completed': {
      const title = 'Crypto withdrawal completed';
      const body = `Your withdrawal of ${amount} ${currency} on ${network} has been sent.`;
      return {
        type: PayNotificationType.GENERAL,
        title,
        body,
        metaData: { event: kind, ...facts },
        push: sameForPush(title, body),
      };
    }
    case 'crypto.withdraw.failed': {
      const title = 'Crypto withdrawal failed';
      const body = `Your withdrawal of ${amount} ${currency} on ${network} could not be completed. The amount is available in your wallet again.`;
      return {
        type: PayNotificationType.GENERAL,
        title,
        body,
        metaData: { event: kind, ...facts },
        push: sameForPush(title, body),
      };
    }
    default: {
      const unreachable: never = kind;
      throw new Error(`Unhandled crypto notification ${String(unreachable)}`);
    }
  }
}

export function tradeNotificationContent(
  kind: TradeNotificationKind,
  trade: CryptoTradeTransaction,
): NotificationContent {
  switch (kind) {
    case 'crypto.buy.initiated': {
      const fiatAmount = decimalString(trade.fiatAmount, 2);
      const cryptoAmount = decimalString(trade.cryptoAmount);
      const title = 'Crypto purchase initiated';
      const body = `Your purchase of ${cryptoAmount} ${trade.cryptoCurrency} for ${fiatAmount} ${trade.fiatCurrency} has been initiated.`;
      return {
        type: PayNotificationType.GENERAL,
        title,
        body,
        metaData: {
          event: kind,
          reference: trade.reference,
          fiatAmount,
          fiatCurrency: trade.fiatCurrency,
          cryptoAmount,
          cryptoCurrency: trade.cryptoCurrency,
          cryptoNetwork: trade.cryptoNetwork,
        },
        push: sameForPush(title, body),
      };
    }
    case 'crypto.buy.processing':
      return tradeUpdate(
        kind,
        trade,
        'Payment received',
        `We received your payment of ${decimalString(trade.fiatAmount, 2)} ${trade.fiatCurrency}. Your ${trade.cryptoCurrency} is on its way.`,
      );
    case 'crypto.buy.completed':
      return tradeUpdate(
        kind,
        trade,
        'Crypto purchase completed',
        `${decimalString(trade.cryptoAmount)} ${trade.cryptoCurrency} has been sent to your wallet.`,
      );
    case 'crypto.buy.cancelled':
      return tradeUpdate(
        kind,
        trade,
        'Crypto purchase expired',
        `Your order for ${decimalString(trade.cryptoAmount)} ${trade.cryptoCurrency} expired before we received payment. Nothing was charged.`,
      );
    case 'crypto.buy.failed':
      return tradeUpdate(
        kind,
        trade,
        'Crypto purchase failed',
        `Your order for ${decimalString(trade.cryptoAmount)} ${trade.cryptoCurrency} could not be completed. If you paid, the payment will be returned.`,
      );
    case 'crypto.sell.initiated':
      return tradeUpdate(
        kind,
        trade,
        'Crypto sale started',
        `We are sending ${decimalString(trade.cryptoAmount)} ${trade.cryptoCurrency} to our payout partner. ${decimalString(trade.fiatAmount, 2)} ${trade.fiatCurrency} will be paid to your ${payoutPlace(trade)} once it arrives.`,
      );
    case 'crypto.sell.processing':
      return tradeUpdate(
        kind,
        trade,
        'Crypto received',
        `Your ${decimalString(trade.cryptoAmount)} ${trade.cryptoCurrency} has arrived. Your ${trade.fiatCurrency} payout is on its way to your ${payoutPlace(trade)}.`,
      );
    case 'crypto.sell.completed':
      return tradeUpdate(
        kind,
        trade,
        'Crypto sale completed',
        `${decimalString(trade.fiatAmount, 2)} ${trade.fiatCurrency} has been paid to your ${payoutPlace(trade)}.`,
      );
    case 'crypto.sell.failed':
      return tradeUpdate(
        kind,
        trade,
        'Crypto sale failed',
        `Your sale of ${decimalString(trade.cryptoAmount)} ${trade.cryptoCurrency} could not be completed. Any crypto that left your wallet will be returned to it.`,
      );
    case 'crypto.sell.refunded':
      return tradeUpdate(
        kind,
        trade,
        'Crypto sale refunded',
        `Your sale of ${decimalString(trade.cryptoAmount)} ${trade.cryptoCurrency} was refunded. The crypto is being returned to your wallet.`,
      );
    case 'crypto.sell.resumed':
      // B26.3 (F2): a holding message. It follows "Crypto sale failed" and says only what is proven: OpenXSwitch verified
      // the send to our payout partner. Whether Quidax pays is not known yet, so it promises nothing about the payout.
      return tradeUpdate(
        kind,
        trade,
        'Update on your crypto sale',
        `We told you earlier that your sale of ${decimalString(trade.cryptoAmount)} ${trade.cryptoCurrency} failed, but we have since confirmed that the ${trade.cryptoCurrency} was sent to our payout partner. We are confirming the sale with them and will update you as soon as we hear back.`,
      );
    case 'crypto.sell.failed_after_resume':
      // B26.3 (F2), worded neutrally in B27: after the holding message, the reopened sale ended FAILED without a payout.
      // That is usually Quidax ending the order, but it can also be OpenXSwitch contradicting itself, so it names no
      // party. The sale is flagged for a person (sale-sent-after-failed / sale-failed-after-send), so it promises
      // follow-up, not a time.
      return tradeUpdate(
        kind,
        trade,
        'Crypto sale failed',
        `Your sale of ${decimalString(trade.cryptoAmount)} ${trade.cryptoCurrency} could not be completed. Our team is following up to return your ${trade.cryptoCurrency}, and we will update you.`,
      );
    default: {
      const unreachable: never = kind;
      throw new Error(`Unhandled trade notification ${String(unreachable)}`);
    }
  }
}

const UTC_TIME = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});

/**
 * What a security alert says, the same in the app, the push and the email (D-030). Plain facts and what to do: no IP
 * address, no code. The app's toast shows 200 characters.
 */
export function securityNotificationContent(
  kind: SecurityNotificationKind,
  happenedAt: Date,
): NotificationContent {
  switch (kind) {
    case 'security.pin_reset': {
      const title = 'Your PIN was reset';
      const body = `Your PIN was reset on ${UTC_TIME.format(happenedAt)} UTC. Withdrawals, sends and sales are locked for ${PIN_RESET_WITHDRAW_LOCK_HOURS} hours. If this was not you, change your password now and contact support: ${SUPPORT_EMAIL}`;
      return {
        type: PayNotificationType.SYSTEM,
        title,
        body,
        metaData: { event: kind },
        push: sameForPush(title, body),
      };
    }
    default: {
      const unreachable: never = kind;
      throw new Error(`Unhandled security notification ${String(unreachable)}`);
    }
  }
}

/**
 * Staff answered a support request. It names the ticket and says nothing of what was written. GENERAL and an `event` of its
 * own: an app that does not know the event shows the words with a bell and opens nothing.
 */
export function supportReplyContent(ticket: {
  id: string;
  number: string;
}): NotificationContent {
  const title = 'We replied to your support request';
  const body = `Open request ${ticket.number} in the app to read our answer.`;
  return {
    type: PayNotificationType.GENERAL,
    title,
    body,
    metaData: {
      event: 'support.replied',
      reference: ticket.number,
      ticketId: ticket.id,
    },
    push: sameForPush(title, body),
  };
}

/** B318: says what happened, with the amount taken this time. The reference is in the app alone, not on a lock screen. */
export function recoveryContent(
  { amount, currency }: Pick<FiatBalanceHistory, 'amount' | 'currency'>,
  reference: string,
): NotificationContent {
  const title = 'We took back a payment';
  const taken = `${fiatString(amount)} ${currency}`;
  const why = (withdrawal: string) =>
    `The bank paid ${withdrawal} after we had returned the money to your wallet, so we took back ${taken}.`;
  return {
    type: PayNotificationType.WITHDRAW,
    title,
    body: why(`your withdrawal ${reference}`),
    metaData: {
      event: 'withdraw.recovered',
      reference,
      amount: fiatString(amount),
      currency,
    },
    push: { title, body: why('a withdrawal of yours') },
  };
}

function payoutPlace({
  paymentMethod,
}: Pick<CryptoTradeTransaction, 'paymentMethod'>): string {
  return paymentMethod === PaymentMethodType.MOBILE_MONEY
    ? 'mobile money account'
    : 'bank account';
}

/** A buy status update (B70). The amounts are the order's own, never a balance, so the push text can carry them. */
function tradeUpdate(
  kind: TradeNotificationKind,
  trade: CryptoTradeTransaction,
  title: string,
  body: string,
): NotificationContent {
  return {
    type: PayNotificationType.GENERAL,
    title,
    body,
    metaData: {
      event: kind,
      reference: trade.reference,
      status: trade.status,
      cryptoCurrency: trade.cryptoCurrency,
      cryptoNetwork: trade.cryptoNetwork,
    },
    push: sameForPush(title, body),
  };
}
