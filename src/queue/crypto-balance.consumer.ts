import { Logger } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import type { Job } from 'bull';
import {
  parseDepositBalanceRefreshJob,
  refreshDepositBalance,
} from '../modules/crypto/lib/crypto-balance-refresh';
import { WalletProviders } from '../modules/crypto/wallets/wallet-providers.service';
import { PrismaService } from '../prisma/prisma.service';
import { BaseQueueConsumer } from './base-queue.consumer';
import { JOBS, QUEUES } from './bull-job';

/**
 * Refreshes the balance of a deposit recorded before the wallet company listed it (M4). A job that finds no line yet throws and
 * is retried with backoff (queue.module.ts); one that runs out of attempts is logged at error by BaseQueueConsumer, and
 * the stored balance stays understated (never overstated) until the token's next event.
 */
@Processor(QUEUES.CRYPTO_BALANCE)
export class CryptoBalanceConsumer extends BaseQueueConsumer {
  protected readonly logger = new Logger(CryptoBalanceConsumer.name);
  protected readonly queueName = QUEUES.CRYPTO_BALANCE;

  constructor(
    private readonly prisma: PrismaService,
    private readonly providers: WalletProviders,
  ) {
    super();
  }

  @Process({ name: JOBS.CRYPTO_DEPOSIT_BALANCE_REFRESH, concurrency: 2 })
  async refresh(job: Job<unknown>) {
    const { cryptoTransactionId } = parseDepositBalanceRefreshJob(job.data);
    return refreshDepositBalance(
      { prisma: this.prisma, providers: this.providers },
      cryptoTransactionId,
    );
  }
}
