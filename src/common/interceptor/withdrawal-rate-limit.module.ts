import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { WithdrawalRateLimitInterceptor } from './withdrawal-rate-limit.interceptor';
import { WithdrawalRateLimitService } from './withdrawal-rate-limit.service';

/**
 * B51: one provider of the 2-minute withdrawal limit for every module that uses @WithdrawalRateLimit, instead of each
 * module declaring its own copies. The service holds no state (the slots live in Redis), so behaviour is unchanged.
 */
@Module({
  imports: [PrismaModule],
  providers: [WithdrawalRateLimitInterceptor, WithdrawalRateLimitService],
  exports: [WithdrawalRateLimitInterceptor, WithdrawalRateLimitService],
})
export class WithdrawalRateLimitModule {}
