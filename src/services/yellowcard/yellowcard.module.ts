import { Module } from '@nestjs/common';
import { YellowCardService } from './yellowcard.service';

@Module({
  providers: [YellowCardService],
  exports: [YellowCardService],
})
export class YellowcardModule {}
