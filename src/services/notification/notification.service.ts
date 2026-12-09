import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PayNotificationType } from '../../modules/pay/constants/pay.enums';
import { redactForLog } from '../../utils/text.util';
import { settleWithin } from '../../utils/timeout.util';
import {
  notificationSubjectId,
  USER_NOTIFICATION_EVENT,
  type UserNotificationEvent,
} from './notification.event';

/**
 * The longest a caller waits for the notification job to reach Redis. Bull's queue.add does not fail while Redis is
 * down, it waits for the connection, so without this a Redis outage would hang every deposit, send and withdrawal
 * response that announces itself.
 */
export const NOTIFICATION_ENQUEUE_TIMEOUT_MS = 2_000;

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

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Announces something the customer should hear about (D-005). Call it only AFTER the transaction that wrote the record
   * has committed: the event names the record, and the consumer reads it back.
   *
   * Awaits the listener, which adds the job to Redis, so a Redis error reaches the caller (who wraps this in bestEffort:
   * the money has already moved, and the failure is logged rather than reported to the customer). A Redis that does not
   * answer is cut off after NOTIFICATION_ENQUEUE_TIMEOUT_MS: logged with the kind and record id only, and the request
   * goes on. The job may still be added when Redis returns (ioredis keeps the command); its jobId dedupes it.
   * Until a transactional outbox exists, a notification lost this way is not retried.
   */
  async notify(event: UserNotificationEvent): Promise<void> {
    const outcome = await settleWithin(
      this.events.emitAsync(USER_NOTIFICATION_EVENT, event),
      NOTIFICATION_ENQUEUE_TIMEOUT_MS,
    );
    if (outcome.settled) return;

    const what = `kind=${event.kind} record=${notificationSubjectId(event)}`;
    this.logger.error(
      `notification enqueue timed out after ${NOTIFICATION_ENQUEUE_TIMEOUT_MS}ms (Redis unreachable?) ${what}`,
    );
    outcome.late.then(
      () => this.logger.warn(`notification enqueued late ${what}`),
      (error: unknown) =>
        this.logger.error(
          `notification enqueue failed late ${what}: ${redactForLog(error)}`,
        ),
    );
  }

  /**
   * Writes an in-app notification directly, now, with no push: for POST /profile/notifications, which returns the row.
   * Notifications about money go through notify().
   */
  async dispatch(input: DispatchNotificationInput) {
    const channel = input.channel ?? 'transaction';

    if (channel === 'transaction') {
      const enabled = await this.isTransactionNotificationsEnabled(
        input.userId,
      );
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

  private async isTransactionNotificationsEnabled(userId: string) {
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { transactionNotificationEnable: true },
    });

    return profile?.transactionNotificationEnable ?? true;
  }
}
