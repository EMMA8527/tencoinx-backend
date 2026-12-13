import { Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue, Process, Processor } from '@nestjs/bull';
import type { Queue } from 'bull';
import { yellowCardSyncConfig } from '../config/env.config';
import { ExchangeRateSyncService } from '../services/exchange-rate/exchange-rate-sync.service';
import { YellowCardCatalogService } from '../services/yellowcard-catalog/yellowcard-catalog.service';
import { BaseQueueConsumer } from './base-queue.consumer';
import { JOBS, QUEUES } from './bull-job';
import { scheduleRepeatableJob } from './repeatable-job';

/**
 * Runs the Yellow Card catalog sync and the exchange-rate sync (YC3) on Bull repeatable jobs, as ReconcileConsumer does.
 * Each sync also holds its own Redis lease. Where Yellow Card is not set up, both return at once and log nothing per run.
 */
@Processor(QUEUES.YELLOW_CARD)
export class YellowCardConsumer
  extends BaseQueueConsumer
  implements OnApplicationBootstrap
{
  protected readonly logger = new Logger(YellowCardConsumer.name);
  protected readonly queueName = QUEUES.YELLOW_CARD;
  /** The syncs log their own result. */
  protected readonly quietJobNames: ReadonlySet<string> = new Set([
    JOBS.YELLOW_CARD_CATALOG_SYNC,
    JOBS.EXCHANGE_RATES_SYNC,
  ]);

  constructor(
    @InjectQueue(QUEUES.YELLOW_CARD) private readonly queue: Queue,
    private readonly catalog: YellowCardCatalogService,
    private readonly rates: ExchangeRateSyncService,
  ) {
    super();
  }

  /** Never blocks boot (scheduleRepeatableJob). */
  onApplicationBootstrap(): void {
    const { queue, logger } = this;
    const { catalogIntervalMs, ratesIntervalMs } = yellowCardSyncConfig();
    void scheduleRepeatableJob({
      queue,
      logger,
      name: JOBS.YELLOW_CARD_CATALOG_SYNC,
      everyMs: catalogIntervalMs,
      label: 'the Yellow Card catalog sync',
    });
    void scheduleRepeatableJob({
      queue,
      logger,
      name: JOBS.EXCHANGE_RATES_SYNC,
      everyMs: ratesIntervalMs,
      label: 'the exchange rate sync',
    });
  }

  @Process({ name: JOBS.YELLOW_CARD_CATALOG_SYNC, concurrency: 1 })
  syncCatalog() {
    return this.catalog.sync();
  }

  @Process({ name: JOBS.EXCHANGE_RATES_SYNC, concurrency: 1 })
  syncRates() {
    return this.rates.sync();
  }
}
