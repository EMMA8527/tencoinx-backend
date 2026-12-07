import { Module } from '@nestjs/common';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PrismaModule } from '../../prisma/prisma.module';
import { DojahModule } from '../../services/dojah/dojah.module';
import { KycController } from './kyc.controller';
import { KycService } from './kyc.service';

@Module({
  imports: [PrismaModule],
  controllers: [KycController],
  providers: [KycService, AuthGuard],
})
export class KycModule { }
