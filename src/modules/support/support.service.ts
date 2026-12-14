import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, SupportTicketStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { maskCardNumbers } from '../../utils/card-number.util';
import { newPublicNumber } from '../../utils/public-number.util';
import { findTransactionRef } from '../../utils/transaction-ref.util';
import {
  afterCursor,
  type Cursor,
  cursorTime,
  decodeCursor,
  inOrderOf,
  pageOf,
} from '../admin/shared/cursor';
import { customerMessage, customerTicketRow } from './customer-ticket';
import type {
  OpenSupportTicketDto,
  SupportMessagesQueryDto,
  SupportTicketsQueryDto,
} from './support.dto';
import {
  DAY_MS,
  MAX_NEW_TICKETS_A_DAY,
  MAX_OPEN_TICKETS,
  statusNow,
} from './support-rules';
import {
  addMessage,
  earlierMessage,
  keyUsedForSomethingElse,
  lockTicket,
} from './ticket-writes';

const { OPEN, WAITING_CUSTOMER, CLOSED } = SupportTicketStatus;
const TIME = Prisma.sql`t.last_message_at`;
const notFound = () => new NotFoundException('Support request not found');

/** The customer's side of support. Everything asks for the customer's own id: another's ticket is not there. */
@Injectable()
export class SupportService {
  constructor(private readonly prisma: PrismaService) {}

  /** The last one written in first. Index (customer_id, last_message_at, id). */
  async list(customerId: string, query: SupportTicketsQueryDto) {
    const { limit } = query;
    const found = await this.prisma.$queryRaw<Cursor[]>`
      SELECT t.id, ${cursorTime(TIME)} AS at FROM support_tickets t
      WHERE t.customer_id = ${customerId}::uuid
        AND ${afterCursor(decodeCursor(query.cursor), TIME, Prisma.sql`t.id`)}
      ORDER BY t.last_message_at DESC, t.id DESC LIMIT ${limit + 1}`;
    const { rows, nextCursor } = pageOf(found, limit);
    const tickets = await this.prisma.supportTicket.findMany({
      where: { id: { in: rows.map(({ id }) => id) }, customerId },
    });
    const now = new Date();
    return {
      data: inOrderOf(rows, tickets).map((row) => customerTicketRow(row, now)),
      nextCursor,
    };
  }

  /** How many tickets have an answer the customer has not read. */
  async unread(customerId: string): Promise<{ count: number }> {
    const [row] = await this.prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM support_tickets
      WHERE customer_id = ${customerId}::uuid AND last_staff_message_at IS NOT NULL
        AND (customer_read_at IS NULL OR customer_read_at < last_staff_message_at)`;
    return row;
  }

  /** The conversation, oldest first. Reading any page of it marks as read what staff had written by then. */
  async get(customerId: string, id: string, query: SupportMessagesQueryDto) {
    const ticket = await this.prisma.supportTicket.findFirst({
      where: { id, customerId },
    });
    if (!ticket) throw notFound();
    const after = Number(query.cursor ?? 0);
    const [messages, transaction] = await Promise.all([
      this.prisma.supportMessage.findMany({
        where: { ticketId: id, sequence: { gt: after } },
        orderBy: { sequence: 'asc' },
        take: query.limit + 1,
      }),
      ticket.transactionKind && ticket.transactionId
        ? this.linked(ticket.transactionKind, ticket.transactionId)
        : null,
    ]);
    const { lastStaffMessageAt } = ticket;
    const row = customerTicketRow(ticket, new Date());
    if (row.unread) {
      // Up to what was there when we read it: an answer that came in between stays unread. Not through Prisma, which would
      // move `updated_at`: staff use that to see whether somebody changed the ticket.
      await this.prisma.$executeRaw`
        UPDATE support_tickets SET customer_read_at = ${lastStaffMessageAt}
        WHERE id = ${id}::uuid AND (customer_read_at IS NULL OR customer_read_at < ${lastStaffMessageAt})`;
    }
    const page = messages.slice(0, query.limit);
    return {
      data: {
        ...row,
        unread: false,
        createdAt: ticket.createdAt.toISOString(),
        transaction,
        messages: page.map(customerMessage),
      },
      nextCursor:
        messages.length > query.limit
          ? String(page.at(-1)?.sequence ?? after)
          : null,
    };
  }

  async open(customerId: string, key: string, dto: OpenSupportTicketDto) {
    const requestKey = `${customerId}:${key}`;
    const subject = maskCardNumbers(dto.subject);
    const id = await this.prisma.$transaction(async (tx) => {
      // One new ticket of a customer at a time: the same request twice, and the limits, are judged on what is there.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`support-customer:${customerId}`}, 0))`;
      const earlier = await tx.supportTicket.findUnique({
        where: { requestKey },
        include: { messages: { where: { sequence: 1 } } },
      });
      if (earlier) {
        const isSame =
          earlier.subject === subject &&
          earlier.category === dto.category &&
          earlier.transactionId === (dto.transaction?.id ?? null) &&
          earlier.messages[0]?.body === maskCardNumbers(dto.message);
        if (!isSame) throw keyUsedForSomethingElse();
        return earlier.id;
      }
      if (dto.transaction) {
        const found = await findTransactionRef(tx, dto.transaction);
        if (found?.userId !== customerId) {
          throw new NotFoundException('Transaction not found');
        }
      }
      const now = new Date();
      await this.assertMayOpen(tx, customerId, now);
      const ticket = await tx.supportTicket.create({
        data: {
          number: newPublicNumber('TKT'),
          subject,
          category: dto.category,
          customerId,
          transactionKind: dto.transaction?.kind ?? null,
          transactionId: dto.transaction?.id ?? null,
          waitingSince: now,
          lastMessageAt: now,
          createdAt: now,
          requestKey,
        },
      });
      await addMessage(
        tx,
        ticket,
        { adminId: null, text: dto.message, requestKey },
        now,
      );
      return ticket.id;
    });
    return this.get(customerId, id, { limit: 50 });
  }

  /** Opens a resolved ticket again. A closed one takes no more: a later question is a new ticket. */
  async write(customerId: string, id: string, key: string, text: string) {
    const message = await this.prisma.$transaction(async (tx) => {
      const ticket = await lockTicket(tx, id, customerId);
      if (!ticket) throw notFound();
      const written = {
        adminId: null,
        text,
        requestKey: `${customerId}:${key}`,
      };
      const earlier = await earlierMessage(tx, id, written);
      if (earlier) return earlier;
      const now = new Date();
      if (statusNow(ticket, now) === CLOSED) {
        throw new ConflictException(
          'This request is closed. Open a new one and we will help you there.',
        );
      }
      return addMessage(tx, ticket, written, now);
    });
    return {
      ...customerMessage(message),
      ticket: await this.row(customerId, id),
    };
  }

  /** Closing a closed one changes nothing and is no error. */
  async close(customerId: string, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const ticket = await lockTicket(tx, id, customerId);
      if (!ticket) throw notFound();
      const now = new Date();
      if (statusNow(ticket, now) === CLOSED) return;
      await tx.supportTicket.update({
        where: { id },
        data: {
          status: CLOSED,
          closedAt: now,
          closedByCustomer: true,
          waitingSince: null,
        },
      });
    });
    return this.row(customerId, id);
  }

  private async row(customerId: string, id: string) {
    const ticket = await this.prisma.supportTicket.findFirst({
      where: { id, customerId },
    });
    if (!ticket) throw notFound();
    return customerTicketRow(ticket, new Date());
  }

  private async linked(
    kind: Parameters<typeof findTransactionRef>[1]['kind'],
    id: string,
  ) {
    const found = await findTransactionRef(this.prisma, { kind, id });
    return found && { kind, id, reference: found.reference };
  }

  private async assertMayOpen(
    tx: Prisma.TransactionClient,
    customerId: string,
    now: Date,
  ): Promise<void> {
    const open = await tx.supportTicket.count({
      where: { customerId, status: { in: [OPEN, WAITING_CUSTOMER] } },
    });
    if (open >= MAX_OPEN_TICKETS) {
      throw new ConflictException(
        `You have ${MAX_OPEN_TICKETS} open requests. Write in one of them, or close one first.`,
      );
    }
    const today = await tx.supportTicket.count({
      where: {
        customerId,
        createdAt: { gt: new Date(now.getTime() - DAY_MS) },
      },
    });
    if (today >= MAX_NEW_TICKETS_A_DAY) {
      throw new HttpException(
        'You have opened many requests today. Write in one of them, or try again tomorrow.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
}
