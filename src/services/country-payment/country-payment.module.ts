import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { CountryPaymentConfigService } from './country-payment-config.service';

@Global()
@Module({
  imports: [PrismaModule],
  providers: [CountryPaymentConfigService],
  exports: [CountryPaymentConfigService],
})
export class CountryPaymentModule {}
