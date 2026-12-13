import { Global, Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { YellowcardModule } from '../yellowcard/yellowcard.module';
import { ExchangeRateSyncService } from './exchange-rate-sync.service';
import { ExchangeRateService } from './exchange-rate.service';

@Global()
@Module({
  imports: [PrismaModule, YellowcardModule],
  providers: [ExchangeRateService, ExchangeRateSyncService],
  exports: [ExchangeRateService, ExchangeRateSyncService],
})
export class ExchangeRateModule {}
