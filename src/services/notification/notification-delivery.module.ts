import { Module } from '@nestjs/common';
import { NotificationDeliveryService } from './notification-delivery.service';
import { PushService } from './push.service';

/** The consumer side of D-005: what a notification job does. PrismaService comes from the global PrismaModule. */
@Module({
  providers: [NotificationDeliveryService, PushService],
  exports: [NotificationDeliveryService, PushService],
})
export class NotificationDeliveryModule {}
