import { Module } from '@nestjs/common';
import { FlutterWaveModule } from '../../services/flutterwave/flutterwave.module';
import { BankController } from './bank/bank.controller';
import { BankService } from './bank/bank.service';
import { PlatformController } from './platform/platform.controller';
import { PlatformService } from './platform/platform.service';
import { RatesController } from './rates/rates.controller';

@Module({
  imports: [FlutterWaveModule],
  controllers: [BankController, PlatformController, RatesController],
  providers: [BankService, PlatformService],
  exports: [BankService],
})
export class MiscModule { }
