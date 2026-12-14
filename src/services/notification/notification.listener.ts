import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { OnEvent } from '@nestjs/event-emitter';
import type { Queue } from 'bull';
import { ensureQueueJob, JOBS, QUEUES } from '../../queue/bull-job';
import {
  isRecoveryEvent,
  isSecurityEvent,
  isSupportEvent,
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
    const payload = idsOnly(event);
    const dedupeKey = notificationDedupeKey(payload);
    const jobs = [
      ensureQueueJob(this.queue, JOBS.NOTIFICATION_DELIVER, payload, dedupeKey),
    ];
    // Its own job, so a push that is retried never sends the email again, nor the other way round. Whether an answer from
    // support is emailed at all is decided when the job runs.
    if (isSecurityEvent(payload) || isSupportEvent(payload)) {
      jobs.push(
        ensureQueueJob(
          this.queue,
          JOBS.NOTIFICATION_EMAIL,
          payload,
          `${dedupeKey}:email`,
        ),
      );
    }
    await Promise.all(jobs);
  }
}

/** The known fields only: whatever else rides on the object never reaches Redis. */
function idsOnly(event: UserNotificationEvent): UserNotificationEvent {
  const { userId } = event;
  if ('fiatTransactionId' in event) {
    const { kind, fiatTransactionId } = event;
    return { kind, userId, fiatTransactionId };
  }
  if ('cryptoTransactionId' in event) {
    const { kind, cryptoTransactionId } = event;
    return { kind, userId, cryptoTransactionId };
  }
  if (isSecurityEvent(event)) {
    const { kind, auditLogId } = event;
    return { kind, userId, auditLogId };
  }
  if (isSupportEvent(event)) {
    const { kind, supportMessageId } = event;
    return { kind, userId, supportMessageId };
  }
  if (isRecoveryEvent(event)) {
    const { kind, ledgerEntryId } = event;
    return { kind, userId, ledgerEntryId };
  }
  const { kind, tradeId } = event;
  return { kind, userId, tradeId };
}
