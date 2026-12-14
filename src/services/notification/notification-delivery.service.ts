import { Injectable, Logger } from '@nestjs/common';
import { AccountStatus, type Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  cryptoNotificationContent,
  fiatNotificationContent,
  recoveryContent,
  securityNotificationContent,
  supportReplyContent,
  tradeNotificationContent,
  type NotificationContent,
} from './notification-content';
import {
  isRecoveryEvent,
  isSecurityEvent,
  isSupportEvent,
  notificationDedupeKey,
  type SecurityNotificationEvent,
  type SecurityNotificationKind,
  type SupportNotificationEvent,
  type UserNotificationEvent,
} from './notification.event';
import { PushService } from './push.service';
import { MailService } from '../mail/mail.service';
import { formatUserName } from '../../utils/user-name.util';

/** The audit row each security alert is about. */
const SECURITY_AUDIT_ACTION: Record<SecurityNotificationKind, string> = {
  'security.pin_reset': 'PIN_RESET_COMPLETED',
};

export type EmailOutcome = { status: 'sent' | 'record-missing' | 'not-due' };

export type DeliveryOutcome =
  | { status: 'skipped'; reason: 'record-missing' | 'disabled-in-preferences' }
  | {
      status: 'delivered';
      inAppCreated: boolean;
      pushSent: number;
      pushCleared: number;
    };

/**
 * Tries before a notification whose record cannot be found is dropped. The event is emitted after the commit, so a
 * missing row is normally a bug; but a read that lands before the commit is visible (a replica, a slow commit) heals on
 * the next try, so it gets a few, with the queue's backoff in between.
 */
export const RECORD_MISSING_MAX_TRIES = 3;

/** The record was not found on a try that is not the last: Bull retries the job. */
export class NotificationRecordMissingError extends Error {
  constructor(dedupeKey: string, attempt: number) {
    super(
      `Notification ${dedupeKey}: record not found on try ${attempt} of ${RECORD_MISSING_MAX_TRIES}; will retry`,
    );
    this.name = 'NotificationRecordMissingError';
  }
}

/** Which try of the job this is, 1-based. */
export type DeliveryAttempt = { attempt: number };

/** Thrown when every push failed for a reason that may pass (FCM down): Bull retries the job. */
export class PushTemporarilyFailedError extends Error {
  constructor(failed: number) {
    super(`All ${failed} push send(s) failed; will retry`);
    this.name = 'PushTemporarilyFailedError';
  }
}

/**
 * The work of one notification job: build the text from the record, write the in-app row once, send the push.
 * Safe to run twice: the in-app row is keyed by its dedupe key, and a retry only happens when no push got through.
 */
@Injectable()
export class NotificationDeliveryService {
  private readonly logger = new Logger(NotificationDeliveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
    private readonly mail: MailService,
  ) {}

  async deliver(
    event: UserNotificationEvent,
    { attempt }: DeliveryAttempt,
  ): Promise<DeliveryOutcome> {
    const dedupeKey = notificationDedupeKey(event);

    const preferences = await this.prisma.userProfile.findUnique({
      where: { userId: event.userId },
      select: {
        transactionNotificationEnable: true,
        pushNotificationEnable: true,
      },
    });
    // Same rule as NotificationService.dispatch: transaction notifications follow the customer's switch (default on);
    // a security alert is always sent, whatever the switches say, push included.
    const alwaysSent = isSecurityEvent(event);
    if (
      !alwaysSent &&
      !isSupportEvent(event) &&
      !isRecoveryEvent(event) &&
      preferences?.transactionNotificationEnable === false
    ) {
      this.logger.debug(
        `Skipped ${event.kind} for user ${event.userId} (disabled in preferences)`,
      );
      return { status: 'skipped', reason: 'disabled-in-preferences' };
    }

    const content = await this.buildContent(event);
    if (!content) {
      this.recordMissing(event, attempt);
      return { status: 'skipped', reason: 'record-missing' };
    }

    const { count } = await this.prisma.notification.createMany({
      data: [
        {
          userId: event.userId,
          type: content.type,
          title: content.title,
          body: content.body,
          metaData: content.metaData,
          dedupeKey,
        },
      ],
      skipDuplicates: true,
    });

    if (!alwaysSent && !preferences?.pushNotificationEnable) {
      return {
        status: 'delivered',
        inAppCreated: count === 1,
        pushSent: 0,
        pushCleared: 0,
      };
    }

    const result = await this.push.sendToUser(event.userId, {
      title: content.push.title,
      body: content.push.body,
      data: {
        event: event.kind,
        reference: content.metaData.reference ?? '',
        ...(content.metaData.ticketId
          ? { ticketId: content.metaData.ticketId }
          : {}),
      },
    });
    if (result.failed > 0 && result.sent === 0) {
      throw new PushTemporarilyFailedError(result.failed);
    }
    return {
      status: 'delivered',
      inAppCreated: count === 1,
      pushSent: result.sent,
      pushCleared: result.cleared,
    };
  }

  /**
   * The email of a security alert, its own job. It goes to the account's address whatever has become of the account
   * since: a thief who deletes it right after must not silence the alert. A failed send throws and Bull retries it.
   */
  async emailSecurityAlert(
    event: SecurityNotificationEvent,
    { attempt }: DeliveryAttempt,
  ): Promise<EmailOutcome> {
    const record = await this.securityRecord(event);
    if (!record) {
      this.recordMissing(event, attempt);
      return { status: 'record-missing' };
    }
    const { title, body } = securityNotificationContent(
      event.kind,
      record.createdAt,
    );
    await this.mail.sendSecurityAlert(
      record.user.email,
      formatUserName(record.user),
      title,
      body,
    );
    return { status: 'sent' };
  }

  /**
   * D-039: the email that staff answered, its own job. A frozen customer gets no push, so only they are sent one. Once for each
   * answer: the row says when, because a finished job is gone from the queue and the same answer can be asked to be sent
   * again. A failed send throws and Bull retries it.
   */
  async emailSupportAnswer(
    event: SupportNotificationEvent,
    { attempt }: DeliveryAttempt,
  ): Promise<EmailOutcome> {
    const answer = await this.prisma.supportMessage.findFirst({
      where: staffAnswer(event),
      select: {
        emailedAt: true,
        ticket: {
          select: {
            number: true,
            customer: {
              select: {
                email: true,
                firstName: true,
                otherName: true,
                lastName: true,
                accountStatus: true,
                deletedAt: true,
              },
            },
          },
        },
      },
    });
    if (!answer) {
      this.recordMissing(event, attempt);
      return { status: 'record-missing' };
    }
    const { number, customer } = answer.ticket;
    if (
      answer.emailedAt !== null ||
      customer.deletedAt !== null ||
      customer.accountStatus !== AccountStatus.FROZEN
    ) {
      return { status: 'not-due' };
    }
    const isSent = await this.mail.sendSupportAnswerNotice(
      customer.email,
      formatUserName(customer),
      number,
    );
    if (!isSent) return { status: 'not-due' };
    await this.prisma.supportMessage.update({
      where: { id: event.supportMessageId },
      data: { emailedAt: new Date() },
    });
    return { status: 'sent' };
  }

  /** Throws while the job has tries left for a missing record; on the last one, logs that the alert is dropped. */
  private recordMissing(event: UserNotificationEvent, attempt: number): void {
    const dedupeKey = notificationDedupeKey(event);
    if (attempt < RECORD_MISSING_MAX_TRIES) {
      throw new NotificationRecordMissingError(dedupeKey, attempt);
    }
    // Logged loudly: after the retries, an emit for a row that does not exist is a bug.
    this.logger.error(
      `Notification ${dedupeKey} dropped: its record does not exist for user ${event.userId}`,
    );
  }

  private securityRecord(event: SecurityNotificationEvent) {
    return this.prisma.userAuditLog.findFirst({
      where: {
        id: event.auditLogId,
        userId: event.userId,
        action: SECURITY_AUDIT_ACTION[event.kind],
      },
      select: {
        createdAt: true,
        user: {
          select: {
            email: true,
            firstName: true,
            otherName: true,
            lastName: true,
          },
        },
      },
    });
  }

  /**
   * Loads the record by id AND owner, so a job can only ever describe the customer's own transaction. O(1) indexed reads.
   */
  private async buildContent(
    event: UserNotificationEvent,
  ): Promise<NotificationContent | null> {
    if ('fiatTransactionId' in event) {
      const tx = await this.prisma.fiatTransaction.findFirst({
        where: { id: event.fiatTransactionId, userId: event.userId },
      });
      if (!tx) return null;
      const counterparty =
        tx.counterpartyId &&
        (event.kind === 'send.completed' || event.kind === 'receive.completed')
          ? await this.prisma.user.findUnique({
              where: { id: tx.counterpartyId },
              select: {
                username: true,
                firstName: true,
                lastName: true,
                otherName: true,
              },
            })
          : null;
      return fiatNotificationContent(event.kind, tx, counterparty);
    }

    if ('cryptoTransactionId' in event) {
      const tx = await this.prisma.cryptoTransaction.findFirst({
        where: { id: event.cryptoTransactionId, userId: event.userId },
      });
      return tx && cryptoNotificationContent(event.kind, tx);
    }

    if (isSecurityEvent(event)) {
      const record = await this.securityRecord(event);
      return (
        record && securityNotificationContent(event.kind, record.createdAt)
      );
    }

    if (isSupportEvent(event)) {
      const message = await this.prisma.supportMessage.findFirst({
        where: staffAnswer(event),
        select: { ticket: { select: { id: true, number: true } } },
      });
      return message && supportReplyContent(message.ticket);
    }

    if (isRecoveryEvent(event)) {
      const entry = await this.prisma.fiatBalanceHistory.findFirst({
        where: { id: event.ledgerEntryId, userId: event.userId },
        select: {
          amount: true,
          currency: true,
          transaction: { select: { reference: true } },
        },
      });
      return entry?.transaction
        ? recoveryContent(entry, entry.transaction.reference)
        : null;
    }

    const trade = await this.prisma.cryptoTradeTransaction.findFirst({
      where: { id: event.tradeId, userId: event.userId },
    });
    return trade && tradeNotificationContent(event.kind, trade);
  }
}

/** The answer an event names, only if staff wrote it and it is this customer's. */
const staffAnswer = ({ supportMessageId, userId }: SupportNotificationEvent) =>
  ({
    id: supportMessageId,
    adminId: { not: null },
    ticket: { customerId: userId },
  }) satisfies Prisma.SupportMessageWhereInput;
