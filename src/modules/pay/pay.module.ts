import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { FlutterWaveModule } from '../../services/flutterwave/flutterwave.module';
import { WithdrawalRateLimitModule } from '../../common/interceptor/withdrawal-rate-limit.module';
import { ProfileModule } from '../profile/profile.module';
import { PayController } from './pay.controller';
import { PayService } from './pay.service';

@Module({
  // B51: ProfileService and the withdrawal limiter come from their modules, not as second copies declared here.
  imports: [
    PrismaModule,
    FlutterWaveModule,
    ProfileModule,
    WithdrawalRateLimitModule,
  ],
  controllers: [PayController],
  providers: [PayService],
  exports: [PayService],
})
export class PayModule {}
