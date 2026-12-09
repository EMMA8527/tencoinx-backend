import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { OnEvent } from '@nestjs/event-emitter';
import type { Queue } from 'bull';
import { ensureQueueJob, JOBS, QUEUES } from '../../queue/bull-job';
import {
  notificationDedupeKey,
  USER_NOTIFICATION_EVENT,
  type UserNotificationEvent,
} from './notification.event';

/**
 * Only enqueues (D-005): an in-process event vanishes if the process dies, a queued job is kept and retried with backoff.
 * The jobId is the notification's dedupe key, so the same event emitted twice is queued once.
 */
@Injectable()
export class NotificationListener {
  constructor(
    @InjectQueue(QUEUES.NOTIFICATION)
    private readonly queue: Queue,
  ) {}

  // promisify + no suppressErrors: emitAsync in NotificationService.notify awaits this and sees a Redis failure.
  @OnEvent(USER_NOTIFICATION_EVENT, { promisify: true, suppressErrors: false })
  async onUserNotification(event: UserNotificationEvent): Promise<void> {
    // Copy the known fields only: whatever else rides on the object never reaches Redis.
    const payload: UserNotificationEvent =
      'fiatTransactionId' in event
        ? {
            kind: event.kind,
            userId: event.userId,
            fiatTransactionId: event.fiatTransactionId,
          }
        : 'cryptoTransactionId' in event
          ? {
              kind: event.kind,
              userId: event.userId,
              cryptoTransactionId: event.cryptoTransactionId,
            }
          : { kind: event.kind, userId: event.userId, tradeId: event.tradeId };

    await ensureQueueJob(
      this.queue,
      JOBS.NOTIFICATION_DELIVER,
      payload,
      notificationDedupeKey(payload),
    );
  }
}
