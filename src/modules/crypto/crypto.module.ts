import { Module } from '@nestjs/common';
import { CryptoService } from './crypto.service';
import { CryptoController } from './crypto.controller';
import { QuidaxModule } from 'src/services/quidax/quidax.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { WithdrawalRateLimitModule } from '../../common/interceptor/withdrawal-rate-limit.module';

@Module({
  // B51: the withdrawal limiter from its module, not a second copy declared here.
  imports: [PrismaModule, QuidaxModule, WithdrawalRateLimitModule],
  controllers: [CryptoController],
  providers: [CryptoService],
  exports: [CryptoService],
})
export class CryptoModule {}
