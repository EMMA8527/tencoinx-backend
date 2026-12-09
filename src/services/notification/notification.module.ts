import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { NotificationListener } from './notification.listener';
import { NotificationService } from './notification.service';

/**
 * The producer side of D-005: NotificationService emits, NotificationListener enqueues. The queue comes from the global
 * QueueModule; EventEmitter2 from EventEmitterModule.forRoot in AppModule.
 */
@Global()
@Module({
  imports: [PrismaModule],
  providers: [NotificationService, NotificationListener],
  exports: [NotificationService],
})
export class NotificationModule {}
