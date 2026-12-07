import { Module } from '@nestjs/common';
import { TermiiService } from './termii.service';
import { ApiKeyModule } from '../api-key/api-key.module';

@Module({
  imports: [ApiKeyModule],
  providers: [TermiiService],
  exports: [TermiiService],
})
export class TermiiModule {}
