import { type SupportTicket, SupportTicketStatus } from '@prisma/client';

/** D-035, docs-admin-design.md section 8: what both sides of a support ticket go by. Pure. */

export const MAX_SUBJECT = 120;
export const MAX_MESSAGE = 4000;
/** Tickets of one customer that are not answered for good yet, and new ones in 24 hours. */
export const MAX_OPEN_TICKETS = 5;
export const MAX_NEW_TICKETS_A_DAY = 10;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a resolved ticket can still be opened again by a message. */
export const REOPEN_MS = 7 * DAY_MS;

/**
 * The status as it is now. A resolved ticket is closed the moment its week is over, whether or not the job that writes that
 * down (TicketCloser) has come by.
 */
export function statusNow(
  { status, resolvedAt }: Pick<SupportTicket, 'status' | 'resolvedAt'>,
  now: Date,
): SupportTicketStatus {
  const isOver =
    status === SupportTicketStatus.RESOLVED &&
    resolvedAt !== null &&
    now.getTime() - resolvedAt.getTime() >= REOPEN_MS;
  return isOver ? SupportTicketStatus.CLOSED : status;
}
