import { ConflictException } from '@nestjs/common';
import {
  type Prisma,
  type SupportTicket,
  SupportTicketStatus,
} from '@prisma/client';
import { maskCardNumbers } from '../../utils/card-number.util';

/**
 * The ticket's row, locked until the transaction ends, and as it is then. Every write to a ticket, its messages and its notes
 * begins here, so two of them happen one after the other: the customer, staff and the job that closes. Null: no such ticket,
 * or not this customer's. Taken after the admin's own locks (admin/shared/admin-locks.ts); nothing else is locked after it.
 */
export async function lockTicket(
  tx: Prisma.TransactionClient,
  id: string,
  customerId?: string,
): Promise<SupportTicket | null> {
  await tx.$queryRaw`SELECT id FROM support_tickets WHERE id = ${id}::uuid FOR UPDATE`;
  return tx.supportTicket.findFirst({ where: { id, customerId } });
}

export type NewMessage = {
  /** Null: the customer. */
  readonly adminId: string | null;
  readonly text: string;
  /** The writer's id and their Idempotency-Key. */
  readonly requestKey: string;
};

export const keyUsedForSomethingElse = () =>
  new ConflictException(
    'This Idempotency-Key was used before, for something else.',
  );

/**
 * What the same request wrote before, or null. A key that was used for anything else is a 409, never a second meaning. Call it
 * under the ticket's lock.
 */
export async function earlierMessage(
  tx: Prisma.TransactionClient,
  ticketId: string,
  { requestKey, text }: NewMessage,
) {
  const earlier = await tx.supportMessage.findUnique({ where: { requestKey } });
  if (
    earlier &&
    (earlier.ticketId !== ticketId || earlier.body !== maskCardNumbers(text))
  ) {
    throw keyUsedForSomethingElse();
  }
  return earlier;
}

/**
 * Adds a message at the end of the conversation and moves the ticket with it: to us when the customer wrote, to the customer
 * when staff did. The caller holds the ticket's lock and has seen that it is not closed. Card numbers are masked here, the
 * one way a message is stored.
 */
export async function addMessage(
  tx: Prisma.TransactionClient,
  ticket: SupportTicket,
  { adminId, text, requestKey }: NewMessage,
  now: Date,
) {
  const sequence = ticket.messageCount + 1;
  const message = await tx.supportMessage.create({
    data: {
      ticketId: ticket.id,
      sequence,
      adminId,
      body: maskCardNumbers(text),
      requestKey,
      createdAt: now,
    },
  });
  await tx.supportTicket.update({
    where: { id: ticket.id },
    data: {
      messageCount: sequence,
      lastMessageAt: now,
      resolvedAt: null,
      ...(adminId === null
        ? {
            status: SupportTicketStatus.OPEN,
            // The wait began with the first message we have not answered, not with the last.
            waitingSince: ticket.waitingSince ?? now,
          }
        : {
            status: SupportTicketStatus.WAITING_CUSTOMER,
            waitingSince: null,
            lastStaffMessageAt: now,
            firstReplyAt: ticket.firstReplyAt ?? now,
            assigneeId: ticket.assigneeId ?? adminId,
          }),
    },
  });
  return message;
}
