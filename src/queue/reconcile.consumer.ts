import { Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue, Process, Processor } from '@nestjs/bull';
import type { Queue } from 'bull';
import { reconcileConfig } from '../config/env.config';
import { WithdrawalReconcilerService } from '../modules/reconciliation/withdrawal-reconciler.service';
import { redactForLog } from '../utils/text.util';
import { settleWithin } from '../utils/timeout.util';
import { BaseQueueConsumer } from './base-queue.consumer';
import { JOBS, QUEUES } from './bull-job';

/** Scheduling talks to Redis; past this it is given up and logged, and the next boot schedules it. */
const SCHEDULE_TIMEOUT_MS = 10_000;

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

  /**
   * Never blocks boot: Bull's calls wait for Redis rather than fail, so they run in the background, bounded by
   * SCHEDULE_TIMEOUT_MS. The API starts serving either way.
   */
  onApplicationBootstrap(): void {
    void this.scheduleInBackground();
  }

  /** Resolves once scheduling has finished, failed or timed out; never rejects. */
  async scheduleInBackground(): Promise<void> {
    const outcome = await settleWithin(
      this.scheduleRepeatable(),
      SCHEDULE_TIMEOUT_MS,
    ).catch((error: unknown) => {
      // Loud: stuck withdrawals wait until a later boot schedules the job, and B35 needs it.
      this.logger.error(
        `Could not schedule withdrawal reconciliation: ${redactForLog(error)}`,
      );
      return null;
    });
    if (outcome && !outcome.settled) {
      this.logger.error(
        `Scheduling withdrawal reconciliation timed out after ${SCHEDULE_TIMEOUT_MS}ms (Redis unreachable?); it is still pending`,
      );
      outcome.late.then(
        () => this.logger.warn('Withdrawal reconciliation scheduled late'),
        (error: unknown) =>
          this.logger.error(
            `Could not schedule withdrawal reconciliation: ${redactForLog(error)}`,
          ),
      );
    }
  }

  private async scheduleRepeatable(): Promise<void> {
    const every = reconcileConfig().intervalMs;
    // A changed interval would otherwise leave the old schedule running next to the new one.
    for (const repeatable of await this.queue.getRepeatableJobs()) {
      if (
        repeatable.name === JOBS.RECONCILE_WITHDRAWALS &&
        Number(repeatable.every) !== every
      ) {
        await this.queue.removeRepeatableByKey(repeatable.key);
      }
    }
    await this.queue.add(
      JOBS.RECONCILE_WITHDRAWALS,
      {},
      { repeat: { every }, jobId: JOBS.RECONCILE_WITHDRAWALS },
    );
    this.logger.log(
      `Withdrawal reconciliation scheduled every ${Math.round(every / 60_000)} min`,
    );
  }

  @Process({ name: JOBS.RECONCILE_WITHDRAWALS, concurrency: 1 })
  async reconcile() {
    return this.reconciler.runOnce();
  }
}
