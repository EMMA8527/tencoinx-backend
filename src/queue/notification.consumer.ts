import { Logger } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import type { Job } from 'bull';
import { NotificationDeliveryService } from '../services/notification/notification-delivery.service';
import {
  isSecurityEvent,
  isSupportEvent,
  parseUserNotificationEvent,
} from '../services/notification/notification.event';
import { BaseQueueConsumer } from './base-queue.consumer';
import { JOBS, QUEUES } from './bull-job';

/** Few jobs per second at our volume; 5 in parallel keeps a burst (a busy deposit minute) from queueing up. */
const NOTIFICATION_CONCURRENCY = 5;

/** Emails are rare (security alerts, answers from support); their own slots, so a slow SMTP server never holds up a push. */
const EMAIL_CONCURRENCY = 2;

@Processor(QUEUES.NOTIFICATION)
export class NotificationConsumer extends BaseQueueConsumer {
  protected readonly logger = new Logger(NotificationConsumer.name);
  protected readonly queueName = QUEUES.NOTIFICATION;
  protected readonly quietJobNames: ReadonlySet<string> = new Set([
    JOBS.NOTIFICATION_DELIVER,
  ]);

  constructor(private readonly delivery: NotificationDeliveryService) {
    super();
  }

  @Process({
    name: JOBS.NOTIFICATION_DELIVER,
    concurrency: NOTIFICATION_CONCURRENCY,
  })
  async deliver(job: Job<unknown>) {
    return this.delivery.deliver(parseUserNotificationEvent(job.data), {
      attempt: job.attemptsMade + 1,
    });
  }

  @Process({ name: JOBS.NOTIFICATION_EMAIL, concurrency: EMAIL_CONCURRENCY })
  async email(job: Job<unknown>) {
    const event = parseUserNotificationEvent(job.data);
    const tries = { attempt: job.attemptsMade + 1 };
    if (isSecurityEvent(event)) {
      return this.delivery.emailSecurityAlert(event, tries);
    }
    if (isSupportEvent(event)) {
      return this.delivery.emailSupportAnswer(event, tries);
    }
    throw new Error(`Notification ${event.kind} has no email`);
  }
}
