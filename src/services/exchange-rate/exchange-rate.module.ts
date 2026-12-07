import { Global, Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { YellowcardModule } from '../yellowcard/yellowcard.module';
import { ExchangeRateService } from './exchange-rate.service';

@Global()
@Module({
  imports: [PrismaModule, YellowcardModule],
  providers: [ExchangeRateService],
  exports: [ExchangeRateService],
})
export class ExchangeRateModule { }
