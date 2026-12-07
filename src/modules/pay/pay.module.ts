import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { FlutterWaveModule } from '../../services/flutterwave/flutterwave.module';
import { PayController } from './pay.controller';
import { PayService } from './pay.service';
import { ProfileService } from '../profile/profile.service';
import { TermiiModule } from 'src/services/termii/termii.module';
import { OtpService } from 'src/services/otp/otp.service';
import { WithdrawalRateLimitInterceptor } from '../../common/interceptor/withdrawal-rate-limit.interceptor';
import { WithdrawalRateLimitService } from '../../common/interceptor/withdrawal-rate-limit.service';

@Module({
  imports: [PrismaModule, FlutterWaveModule, TermiiModule],
  controllers: [PayController],
  providers: [
    PayService,
    ProfileService,
    OtpService,
    WithdrawalRateLimitInterceptor,
    WithdrawalRateLimitService,
  ],
  exports: [PayService],
})
export class PayModule {}
