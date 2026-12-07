import { Module } from '@nestjs/common';
import { CryptoService } from './crypto.service';
import { CryptoController } from './crypto.controller';
import { QuidaxModule } from 'src/services/quidax/quidax.module';
import { WithdrawalRateLimitInterceptor } from '../../common/interceptor/withdrawal-rate-limit.interceptor';
import { PrismaModule } from '../../prisma/prisma.module';
import { WithdrawalRateLimitService } from '../../common/interceptor/withdrawal-rate-limit.service';

@Module({
  imports: [PrismaModule, QuidaxModule],
  controllers: [CryptoController],
  providers: [
    CryptoService,
    WithdrawalRateLimitInterceptor,
    WithdrawalRateLimitService,
  ],
  exports: [CryptoService],
})
export class CryptoModule {}
