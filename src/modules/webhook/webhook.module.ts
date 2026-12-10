import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { NotificationModule } from '../../services/notification/notification.module';
import { WebhookService } from './webhook.service';
import { WebhookController } from './webhook.controller';
import { DojahModule } from 'src/services/dojah/dojah.module';
import { FlutterWaveModule } from '../../services/flutterwave/flutterwave.module';
import { QuidaxModule } from '../../services/quidax/quidax.module';

@Module({
  imports: [
    PrismaModule,
    NotificationModule,
    DojahModule,
    FlutterWaveModule,
    QuidaxModule,
  ],
  controllers: [WebhookController],
  providers: [WebhookService],
})
export class WebhookModule {}
