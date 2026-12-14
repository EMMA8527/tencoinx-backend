import { Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue, Process, Processor } from '@nestjs/bull';
import type { Queue } from 'bull';
import {
  reconcileConfig,
  walletDepositCheckConfig,
} from '../config/env.config';
import { WalletDepositCheckService } from '../modules/reconciliation/wallet-deposit-check.service';
import { WithdrawalReconcilerService } from '../modules/reconciliation/withdrawal-reconciler.service';
import { BaseQueueConsumer } from './base-queue.consumer';
import { JOBS, QUEUES } from './bull-job';
import { scheduleRepeatableJob } from './repeatable-job';

/**
 * Runs the withdrawal reconciliation (B35) and the check for missed crypto deposits (B302), each on its own Bull repeatable
 * job. Bull adds one repeat per (name, interval), so every instance can register it at boot and it still runs once per
 * tick; each run itself also holds its own Redis lock.
 */
@Processor(QUEUES.RECONCILE)
export class ReconcileConsumer
  extends BaseQueueConsumer
  implements OnApplicationBootstrap
{
  protected readonly logger = new Logger(ReconcileConsumer.name);
  protected readonly queueName = QUEUES.RECONCILE;
  /** The deposit check logs only what it finds. */
  protected readonly quietJobNames: ReadonlySet<string> = new Set([
    JOBS.CHECK_WALLET_DEPOSITS,
  ]);

  constructor(
    @InjectQueue(QUEUES.RECONCILE) private readonly queue: Queue,
    private readonly reconciler: WithdrawalReconcilerService,
    private readonly deposits: WalletDepositCheckService,
  ) {
    super();
  }

  /** Never blocks boot: the API starts serving whether or not Redis answers (scheduleRepeatableJob). */
  onApplicationBootstrap(): void {
    const { queue, logger } = this;
    const { enabled, intervalMs } = walletDepositCheckConfig();
    void scheduleRepeatableJob({
      queue,
      logger,
      name: JOBS.RECONCILE_WITHDRAWALS,
      everyMs: reconcileConfig().intervalMs,
      label: 'withdrawal reconciliation',
    });
    void scheduleRepeatableJob({
      queue,
      logger,
      name: JOBS.CHECK_WALLET_DEPOSITS,
      everyMs: intervalMs,
      label: 'the check for missed crypto deposits',
    });
    if (!enabled) {
      logger.warn(
        'The check for missed crypto deposits is off (WALLET_DEPOSIT_CHECK_ENABLED): a deposit whose webhook never comes is not found',
      );
    }
  }

  @Process({ name: JOBS.RECONCILE_WITHDRAWALS, concurrency: 1 })
  async reconcile() {
    return this.reconciler.runOnce();
  }

  @Process({ name: JOBS.CHECK_WALLET_DEPOSITS, concurrency: 1 })
  checkDeposits() {
    return this.deposits.runOnce();
  }
}
