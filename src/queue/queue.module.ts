import { Global, Logger, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { queueConfig } from '../config/env.config';
import { ReconciliationModule } from '../modules/reconciliation/reconciliation.module';
import { NotificationDeliveryModule } from '../services/notification/notification-delivery.module';
import { QUEUES } from './bull-job';
import { NotificationConsumer } from './notification.consumer';
import { ReconcileConsumer } from './reconcile.consumer';

const { backoffDelayMs, processorsEnabled } = queueConfig();

/**
 * Transient failures (pool timeout, provider 5xx, FCM blip) clear in seconds, so retry quickly and back off from there:
 * 5s, 15s, 35s, 75s, ... (Bull exponential = (2^attempt - 1) x delay).
 */
const backoff = { type: 'exponential', delay: backoffDelayMs };

const DAY_SECONDS = 24 * 60 * 60;
/**
 * Keep failed jobs long enough to inspect and replay after an incident. Safe here because the producer re-enqueues through
 * ensureQueueJob, which retries a kept failure instead of silently skipping a re-add with the same jobId, and because the
 * payloads hold ids only (notification.event.ts): nothing personal sits in Redis for the week.
 */
const keepFailed = { age: 7 * DAY_SECONDS, count: 1000 };

const SharedQueues = BullModule.registerQueue(
  {
    name: QUEUES.NOTIFICATION,
    // FIFO: the oldest notification first. The consumer is idempotent (dedupeKey), so retries never double a row.
    defaultJobOptions: {
      removeOnComplete: true,
      removeOnFail: keepFailed,
      attempts: 5,
      backoff,
    },
  },
  {
    name: QUEUES.RECONCILE,
    // A run reads up to a few hundred rows and calls providers with 30s timeouts: Bull's 30s default lock would mark it
    // stalled and start a second copy. The run lock makes that harmless, but it would still waste provider calls.
    settings: {
      lockDuration: 10 * 60 * 1000,
      stalledInterval: 60 * 1000,
      maxStalledCount: 1,
    },
    // No retries: the next tick is the retry. A failed run is logged and kept briefly.
    defaultJobOptions: {
      removeOnComplete: true,
      removeOnFail: 50,
      attempts: 1,
    },
  },
);

/** Processors only where this instance may consume jobs; producers (the queues) are always available. */
const QUEUE_CONSUMERS = [NotificationConsumer, ReconcileConsumer];

if (!processorsEnabled) {
  new Logger('QueueModule').warn(
    'Bull processors are disabled on this instance (QUEUE_PROCESSORS_ENABLED=0)',
  );
}

@Global()
@Module({
  imports: [SharedQueues, NotificationDeliveryModule, ReconciliationModule],
  providers: processorsEnabled ? QUEUE_CONSUMERS : [],
  exports: [SharedQueues],
})
export class QueueModule {}
