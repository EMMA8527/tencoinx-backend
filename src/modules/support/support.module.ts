import { Module } from '@nestjs/common';
import { SupportController } from './support.controller';
import { SupportService } from './support.service';
import { TicketCloser } from './ticket-closer.service';

/** D-035: support tickets, the customer's side. The staff's is modules/admin/support. */
@Module({
  controllers: [SupportController],
  providers: [SupportService, TicketCloser],
  exports: [TicketCloser],
})
export class SupportModule {}
