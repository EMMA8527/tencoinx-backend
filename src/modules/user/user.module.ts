import { Module } from '@nestjs/common';
import { AuthenticationModule } from '../authentication/authentication.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { UserController } from './user.controller';
import { UserService } from './user.service';
import { OtpService } from '../../services/otp/otp.service';
import { MailService } from 'src/services/mail/mail.service';
import { PayModule } from '../pay/pay.module';
import { CryptoModule } from '../crypto/crypto.module';

@Module({
  imports: [PrismaModule, AuthenticationModule, PayModule, CryptoModule],
  controllers: [UserController],
  providers: [UserService, OtpService, MailService],
})
export class UserModule { }
