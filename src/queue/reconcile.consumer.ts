import { Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue, Process, Processor } from '@nestjs/bull';
import type { Queue } from 'bull';
import { reconcileConfig } from '../config/env.config';
import { WithdrawalReconcilerService } from '../modules/reconciliation/withdrawal-reconciler.service';
import { BaseQueueConsumer } from './base-queue.consumer';
import { JOBS, QUEUES } from './bull-job';
import { scheduleRepeatableJob } from './repeatable-job';

/**
 * Runs the withdrawal reconciliation (B35) on a Bull repeatable job. Bull adds one repeat per (name, interval), so every
 * instance can register it at boot and it still runs once per tick; the run itself also holds a Redis lock.
 */
@Processor(QUEUES.RECONCILE)
export class ReconcileConsumer
  extends BaseQueueConsumer
  implements OnApplicationBootstrap
{
  protected readonly logger = new Logger(ReconcileConsumer.name);
  protected readonly queueName = QUEUES.RECONCILE;

  constructor(
    @InjectQueue(QUEUES.RECONCILE) private readonly queue: Queue,
    private readonly reconciler: WithdrawalReconcilerService,
  ) {
    super();
  }

  /** Never blocks boot: the API starts serving whether or not Redis answers (scheduleRepeatableJob). */
  onApplicationBootstrap(): void {
    void scheduleRepeatableJob({
      queue: this.queue,
      logger: this.logger,
      name: JOBS.RECONCILE_WITHDRAWALS,
      everyMs: reconcileConfig().intervalMs,
      label: 'withdrawal reconciliation',
    });
  }

  @Process({ name: JOBS.RECONCILE_WITHDRAWALS, concurrency: 1 })
  async reconcile() {
    return this.reconciler.runOnce();
  }
}
