import { Module } from '@nestjs/common';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PrismaModule } from '../../prisma/prisma.module';
import { MailService } from '../../services/mail/mail.service';
import { OtpModule } from '../../services/otp/otp.module';
import { AuthenticationController } from './authentication.controller';
import { AuthenticationService } from './authentication.service';

@Module({
  imports: [PrismaModule, OtpModule],
  controllers: [AuthenticationController],
  providers: [AuthenticationService, MailService, AuthGuard],
  exports: [AuthenticationService, AuthGuard],
})
export class AuthenticationModule { }
