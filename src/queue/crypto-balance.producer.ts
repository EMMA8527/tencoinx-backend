import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import type { Queue } from 'bull';
import type { DepositBalanceRefresher } from '../modules/crypto/lib/openxswitch-webhook';
import { redactForLog } from '../utils/text.util';
import { settleWithin } from '../utils/timeout.util';
import { ensureQueueJob, JOBS, QUEUES } from './bull-job';

/** As for notifications: Bull's add waits for Redis instead of failing, so the webhook answer must not wait on it. */
export const BALANCE_REFRESH_ENQUEUE_TIMEOUT_MS = 2_000;

/**
 * Queues a deposit's balance refresh (M4). One job per deposit (the jobId), however many deliveries ask. Never throws:
 * the deposit is already recorded, so a lost request is logged and the token's next event, or a redelivery, refreshes
 * the balance instead.
 */
@Injectable()
export class CryptoBalanceRefreshProducer implements DepositBalanceRefresher {
  private readonly logger = new Logger(CryptoBalanceRefreshProducer.name);

  constructor(
    @InjectQueue(QUEUES.CRYPTO_BALANCE) private readonly queue: Queue,
  ) {}

  async request(cryptoTransactionId: string): Promise<void> {
    const what = `deposit=${cryptoTransactionId}`;
    try {
      const outcome = await settleWithin(
        ensureQueueJob(
          this.queue,
          JOBS.CRYPTO_DEPOSIT_BALANCE_REFRESH,
          { cryptoTransactionId },
          `crypto-balance:${cryptoTransactionId}`,
        ),
        BALANCE_REFRESH_ENQUEUE_TIMEOUT_MS,
      );
      if (outcome.settled) return;
      this.logger.error(
        `balance refresh enqueue timed out after ${BALANCE_REFRESH_ENQUEUE_TIMEOUT_MS}ms (Redis unreachable?) ${what}`,
      );
      outcome.late.then(
        () => this.logger.warn(`balance refresh enqueued late ${what}`),
        (error: unknown) =>
          this.logger.error(
            `balance refresh enqueue failed late ${what}: ${redactForLog(error)}`,
          ),
      );
    } catch (error) {
      this.logger.error(
        `balance refresh enqueue failed ${what}: ${redactForLog(error)}`,
      );
    }
  }
}
