/**
 * Notification events (D-005). Domain code emits one of these through EventEmitter2 after its database transaction has
 * committed; NotificationListener only adds it to the Bull notification-queue; NotificationConsumer writes the in-app
 * row and sends the push.
 *
 * An event names the record it is about and nothing else: no amount, no name, no email or phone. The queue keeps job
 * payloads in Redis (failed ones for days), so the text is built by the consumer from the database row, which is the
 * source of truth anyway.
 */

/** The one EventEmitter2 event name; the payload's `kind` says what happened. */
export const USER_NOTIFICATION_EVENT = 'notification.user';

/** Built from a FiatTransaction. */
export const FIAT_NOTIFICATION_KINDS = [
  'deposit.credited',
  'withdraw.initiated',
  'withdraw.completed',
  'withdraw.failed',
  'send.completed',
  'receive.completed',
] as const;

/** Built from a CryptoTransaction. */
export const CRYPTO_NOTIFICATION_KINDS = [
  'crypto.deposit.credited',
  'crypto.withdraw.initiated',
  'crypto.withdraw.completed',
  'crypto.withdraw.failed',
] as const;

/** Built from a CryptoTradeTransaction. */
export const TRADE_NOTIFICATION_KINDS = [
  'crypto.buy.initiated',
  // B70: written when Quidax's verified status moves the buy (quidax-buy.ts), once per kind and trade (dedupeKey).
  'crypto.buy.processing',
  'crypto.buy.completed',
  'crypto.buy.cancelled',
  'crypto.buy.failed',
  // B26 (D-011): a sale's verified progress (crypto-sale.ts), once per kind and trade. Quidax pays the bank directly.
  'crypto.sell.initiated',
  'crypto.sell.processing',
  'crypto.sell.completed',
  'crypto.sell.failed',
  'crypto.sell.refunded',
  // B26.2 (N3), reworded in B26.3 (F2): a sale we had told the customer failed is not over after all (F1,
  // reopenSentSale): OpenXSwitch verified the send to Quidax. A holding message; it promises no payout. Once per trade.
  'crypto.sell.resumed',
  // B26.3 (F2): a reopened sale that then fails (saleMoveNotificationKind). Its own kind, because crypto.sell.failed was
  // already sent for the trade and is deduplicated. Once per trade.
  'crypto.sell.failed_after_resume',
] as const;

/**
 * About the account's security. Built from the UserAuditLog row of what happened. Always sent: the customer's
 * notification switches do not apply, and an email goes with the in-app row and the push (D-030).
 */
export const SECURITY_NOTIFICATION_KINDS = ['security.pin_reset'] as const;

/**
 * About a support request: staff answered (D-035). Built from the SupportMessage row, whose text is in neither the notice nor
 * the push. The customer's switch for transaction notices does not apply; the one for pushes does.
 */
export const SUPPORT_NOTIFICATION_KINDS = ['support.replied'] as const;

/**
 * Money taken back from a wallet (B318). Built from the FiatBalanceHistory row, because one withdrawal can be taken back in
 * parts and the customer hears of each. Always in the app: it is not a transaction the customer made. The switch for pushes
 * applies.
 */
export const RECOVERY_NOTIFICATION_KINDS = ['withdraw.recovered'] as const;

export type FiatNotificationKind = (typeof FIAT_NOTIFICATION_KINDS)[number];
export type CryptoNotificationKind = (typeof CRYPTO_NOTIFICATION_KINDS)[number];
export type TradeNotificationKind = (typeof TRADE_NOTIFICATION_KINDS)[number];

export type SecurityNotificationKind =
  (typeof SECURITY_NOTIFICATION_KINDS)[number];

export type SecurityNotificationEvent = {
  kind: SecurityNotificationKind;
  userId: string;
  auditLogId: string;
};

export type SupportNotificationEvent = {
  kind: (typeof SUPPORT_NOTIFICATION_KINDS)[number];
  userId: string;
  supportMessageId: string;
};

export type RecoveryNotificationEvent = {
  kind: (typeof RECOVERY_NOTIFICATION_KINDS)[number];
  userId: string;
  ledgerEntryId: string;
};

export type UserNotificationEvent =
  | RecoveryNotificationEvent
  | SupportNotificationEvent
  | SecurityNotificationEvent
  | { kind: FiatNotificationKind; userId: string; fiatTransactionId: string }
  | {
      kind: CryptoNotificationKind;
      userId: string;
      cryptoTransactionId: string;
    }
  | { kind: TradeNotificationKind; userId: string; tradeId: string };

export function isSecurityEvent(
  event: UserNotificationEvent,
): event is SecurityNotificationEvent {
  return 'auditLogId' in event;
}

export function isSupportEvent(
  event: UserNotificationEvent,
): event is SupportNotificationEvent {
  return 'supportMessageId' in event;
}

export function isRecoveryEvent(
  event: UserNotificationEvent,
): event is RecoveryNotificationEvent {
  return 'ledgerEntryId' in event;
}

export type NotificationKind = UserNotificationEvent['kind'];

/** The id of the record the event is about. */
export function notificationSubjectId(event: UserNotificationEvent): string {
  if ('fiatTransactionId' in event) return event.fiatTransactionId;
  if ('cryptoTransactionId' in event) return event.cryptoTransactionId;
  if (isSecurityEvent(event)) return event.auditLogId;
  if (isSupportEvent(event)) return event.supportMessageId;
  if (isRecoveryEvent(event)) return event.ledgerEntryId;
  return event.tradeId;
}

/**
 * One notification per (event kind, record): the Bull jobId and the in-app row's unique dedupeKey. A retried job or a
 * duplicate emit can then never write a second row.
 */
export function notificationDedupeKey(event: UserNotificationEvent): string {
  return `${event.kind}:${notificationSubjectId(event)}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALL_KINDS: ReadonlySet<string> = new Set<string>([
  ...FIAT_NOTIFICATION_KINDS,
  ...CRYPTO_NOTIFICATION_KINDS,
  ...TRADE_NOTIFICATION_KINDS,
  ...SECURITY_NOTIFICATION_KINDS,
  ...SUPPORT_NOTIFICATION_KINDS,
  ...RECOVERY_NOTIFICATION_KINDS,
]);

function isKindOf<K extends string>(
  kinds: readonly K[],
  kind: string,
): kind is K {
  return (kinds as readonly string[]).includes(kind);
}

/**
 * Re-checks a payload read back from Redis. Jobs outlive deploys, so a job written by an older or newer build must be
 * refused loudly rather than half-handled.
 */
export function parseUserNotificationEvent(
  data: unknown,
): UserNotificationEvent {
  if (!data || typeof data !== 'object')
    throw new Error('Notification job has no payload');
  const record = data as Record<string, unknown>;
  const { kind, userId } = record;
  if (typeof kind !== 'string' || !ALL_KINDS.has(kind)) {
    throw new Error(`Unknown notification kind: ${String(kind)}`);
  }
  if (typeof userId !== 'string' || !UUID.test(userId)) {
    throw new Error('Notification job has an invalid userId');
  }

  const id = (field: string): string => {
    const value = record[field];
    if (typeof value !== 'string' || !UUID.test(value)) {
      throw new Error(`Notification job ${kind} has an invalid ${field}`);
    }
    return value;
  };

  if (isKindOf(FIAT_NOTIFICATION_KINDS, kind)) {
    return { kind, userId, fiatTransactionId: id('fiatTransactionId') };
  }
  if (isKindOf(CRYPTO_NOTIFICATION_KINDS, kind)) {
    return { kind, userId, cryptoTransactionId: id('cryptoTransactionId') };
  }
  if (isKindOf(TRADE_NOTIFICATION_KINDS, kind)) {
    return { kind, userId, tradeId: id('tradeId') };
  }
  if (isKindOf(SECURITY_NOTIFICATION_KINDS, kind)) {
    return { kind, userId, auditLogId: id('auditLogId') };
  }
  if (isKindOf(SUPPORT_NOTIFICATION_KINDS, kind)) {
    return { kind, userId, supportMessageId: id('supportMessageId') };
  }
  if (isKindOf(RECOVERY_NOTIFICATION_KINDS, kind)) {
    return { kind, userId, ledgerEntryId: id('ledgerEntryId') };
  }
  throw new Error(`Unhandled notification kind: ${kind}`);
}
