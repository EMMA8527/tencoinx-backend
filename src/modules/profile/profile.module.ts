import { Module } from '@nestjs/common';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PrismaModule } from '../../prisma/prisma.module';
import { FlutterWaveModule } from '../../services/flutterwave/flutterwave.module';
import { OtpModule } from '../../services/otp/otp.module';
import { TermiiModule } from '../../services/termii/termii.module';
import { ProfileController } from './profile.controller';
import { ProfileService } from './profile.service';

@Module({
  imports: [PrismaModule, FlutterWaveModule, TermiiModule, OtpModule],
  controllers: [ProfileController],
  providers: [ProfileService, AuthGuard],
  exports: [ProfileService],
})
export class ProfileModule {}
