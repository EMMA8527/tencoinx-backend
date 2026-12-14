import type { SupportMessage, SupportTicket } from '@prisma/client';
import { statusNow } from './support-rules';

/**
 * What a customer is sent about a ticket, field by field: the only place that decides it. Never here: the priority, who it is
 * assigned to or who wrote, the notes, a referral, and `updatedAt`, which moves when staff do something the customer is not
 * told.
 */

export function customerTicketRow(ticket: SupportTicket, now: Date) {
  const { lastStaffMessageAt, customerReadAt } = ticket;
  return {
    id: ticket.id,
    number: ticket.number,
    subject: ticket.subject,
    category: ticket.category,
    status: statusNow(ticket, now),
    lastMessageAt: ticket.lastMessageAt.toISOString(),
    unread:
      lastStaffMessageAt !== null &&
      (customerReadAt === null || customerReadAt < lastStaffMessageAt),
  };
}

/** Staff have no name here: the app shows "TenCoinX support". */
export function customerMessage(message: SupportMessage) {
  return {
    id: message.id,
    from: message.adminId === null ? ('CUSTOMER' as const) : ('STAFF' as const),
    message: message.body,
    createdAt: message.createdAt.toISOString(),
  };
}
