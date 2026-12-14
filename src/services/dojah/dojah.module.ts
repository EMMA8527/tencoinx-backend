import { Module } from '@nestjs/common';
import { DojahService } from './dojah.service';
import { HeldVerifications } from './held-verifications.service';

@Module({
  providers: [DojahService, HeldVerifications],
  exports: [DojahService, HeldVerifications],
})
export class DojahModule {}
