import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { REOPEN_MS } from './support-rules';

const PER_STEP = 500;
const MAX_STEPS = 20;

/** Closes tickets that were resolved a week ago and that nobody wrote in since. */
@Injectable()
export class TicketCloser {
  private readonly logger = new Logger(TicketCloser.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Safe to run twice, and at once. A ticket somebody is writing in is locked and left for the next run; one that was opened
   * again a moment ago is not RESOLVED any more when its lock is free. Index support_tickets_resolved_idx.
   */
  async runOnce(now = new Date()): Promise<{ closed: number }> {
    const before = new Date(now.getTime() - REOPEN_MS);
    let closed = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      const count = await this.prisma.$executeRaw`
        UPDATE support_tickets SET status = 'CLOSED', closed_at = ${now}, updated_at = ${now}
        WHERE id IN (
          SELECT id FROM support_tickets WHERE status = 'RESOLVED' AND resolved_at <= ${before}
          ORDER BY resolved_at LIMIT ${PER_STEP} FOR UPDATE SKIP LOCKED)`;
      closed += count;
      if (count < PER_STEP) break;
    }
    if (closed > 0) this.logger.log(`Closed ${closed} resolved tickets`);
    return { closed };
  }
}
