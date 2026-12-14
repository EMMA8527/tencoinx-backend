import { Global, Logger, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { queueConfig } from '../config/env.config';
import { ReconciliationModule } from '../modules/reconciliation/reconciliation.module';
import { SupportModule } from '../modules/support/support.module';
import { ExchangeRateModule } from '../services/exchange-rate/exchange-rate.module';
import { NotificationDeliveryModule } from '../services/notification/notification-delivery.module';
import { YellowCardCatalogModule } from '../services/yellowcard-catalog/yellowcard-catalog.module';
import { QUEUES } from './bull-job';
import { CryptoBalanceConsumer } from './crypto-balance.consumer';
import { CryptoBalanceRefreshProducer } from './crypto-balance.producer';
import { NotificationConsumer } from './notification.consumer';
import { ReconcileConsumer } from './reconcile.consumer';
import { YellowCardConsumer } from './yellowcard.consumer';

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
  {
    name: QUEUES.YELLOW_CARD,
    // As for the reconciler: a run waits on slow provider calls, and the next tick is the retry. The rates run asks for one
    // currency after another, each up to 3 tries of 10 s.
    settings: {
      lockDuration: 10 * 60 * 1000,
      stalledInterval: 60 * 1000,
      maxStalledCount: 1,
    },
    defaultJobOptions: {
      removeOnComplete: true,
      removeOnFail: 50,
      attempts: 1,
    },
  },
  {
    name: QUEUES.CRYPTO_BALANCE,
    // M4: OpenXSwitch usually lists a new token's balance within seconds. 12 attempts at the default 5s base spread over
    // about 5.7 hours (5s x (2^12 - 1)), inside the 12 hours OpenXSwitch itself keeps retrying a webhook. A job that gives
    // up is kept a week; a redelivery or the next event for the deposit retries it (ensureQueueJob).
    defaultJobOptions: {
      removeOnComplete: true,
      removeOnFail: keepFailed,
      attempts: 12,
      backoff,
    },
  },
);

/** Processors only where this instance may consume jobs; producers (the queues) are always available. */
const QUEUE_CONSUMERS = [
  NotificationConsumer,
  ReconcileConsumer,
  CryptoBalanceConsumer,
  YellowCardConsumer,
];

if (!processorsEnabled) {
  new Logger('QueueModule').warn(
    'Bull processors are disabled on this instance (QUEUE_PROCESSORS_ENABLED=0)',
  );
}

@Global()
@Module({
  imports: [
    SharedQueues,
    NotificationDeliveryModule,
    ReconciliationModule,
    SupportModule,
    ExchangeRateModule,
    YellowCardCatalogModule,
  ],
  providers: [
    CryptoBalanceRefreshProducer,
    ...(processorsEnabled ? QUEUE_CONSUMERS : []),
  ],
  exports: [SharedQueues, CryptoBalanceRefreshProducer],
})
export class QueueModule {}
