import { Module } from '@nestjs/common';
import { CountryPaymentModule } from '../country-payment/country-payment.module';
import { FlutterWaveService } from './flutterwave.service';

@Module({
  imports: [CountryPaymentModule],
  providers: [FlutterWaveService],
  exports: [FlutterWaveService],
})
export class FlutterWaveModule {}
