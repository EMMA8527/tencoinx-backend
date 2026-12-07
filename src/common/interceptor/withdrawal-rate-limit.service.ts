import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export type WithdrawalKind = 'fiat' | 'crypto';

const WITHDRAWAL_RATE_LIMIT_WINDOW_MS = 2 * 60 * 1000; // 2 minutes

@Injectable()
export class WithdrawalRateLimitService {
  private readonly logger = new Logger(WithdrawalRateLimitService.name);

  constructor(private readonly prisma: PrismaService) {}

  async canWithdraw(
    userId: string,
    kind: WithdrawalKind,
  ): Promise<{ allowed: boolean; resetAt: number }> {
    const now = Date.now();
    const record = await this.prisma.withdrawalRateLimit.findUnique({
      where: { userId_kind: { userId, kind } },
    });

    const resetAt = record
      ? record.lastAttemptAt.getTime() + WITHDRAWAL_RATE_LIMIT_WINDOW_MS
      : now;

    return {
      allowed: !record || now >= resetAt,
      resetAt,
    };
  }

  async recordSuccessfulWithdrawal(
    userId: string,
    kind: WithdrawalKind,
  ): Promise<void> {
    const lastAttemptAt = new Date();
    try {
      await this.prisma.withdrawalRateLimit.upsert({
        where: { userId_kind: { userId, kind } },
        create: {
          userId,
          kind,
          lastAttemptAt,
        },
        update: {
          lastAttemptAt,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to update ${kind} withdrawal timestamp for ${userId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
