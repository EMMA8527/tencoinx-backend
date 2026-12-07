import { Module } from '@nestjs/common';
import { QuidaxService } from './quidax.service';

@Module({
  providers: [QuidaxService],
  exports: [QuidaxService],
})
export class QuidaxModule {}
