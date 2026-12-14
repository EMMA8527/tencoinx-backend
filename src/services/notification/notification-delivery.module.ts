import { Module } from '@nestjs/common';
import { NotificationDeliveryService } from './notification-delivery.service';
import { ApnsTokenService } from './apns-token.service';
import { MailService } from '../mail/mail.service';
import { PushService } from './push.service';

/** The consumer side of D-005: what a notification job does. PrismaService comes from the global PrismaModule. */
@Module({
  providers: [
    NotificationDeliveryService,
    PushService,
    ApnsTokenService,
    MailService,
  ],
  exports: [NotificationDeliveryService, PushService, ApnsTokenService],
})
export class NotificationDeliveryModule {}
