import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  type SupportTicket,
  SupportTicketPriority,
  SupportTicketStatus,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { NotificationService } from '../../../services/notification/notification.service';
import { bestEffort } from '../../../utils/best-effort.util';
import { maskCardNumbers } from '../../../utils/card-number.util';
import { statusNow } from '../../support/support-rules';
import {
  addMessage,
  earlierMessage,
  keyUsedForSomethingElse,
  lockTicket,
} from '../../support/ticket-writes';
import type { AdminActor, SignedInContext } from '../access/admin-access';
import { holds } from '../access/permissions';
import {
  AdminAuditReader,
  type HistoryStep,
} from '../audit/admin-audit.reader';
import { AdminAudit, type AuditChange } from '../audit/admin-audit.service';
import { maySeeReferrals, REFERRED } from '../compliance/case-visibility';
import { openCase } from '../compliance/open-case';
import { customerSearch } from '../customers/customer-search';
import { conflict } from '../shared/admin-errors';
import { holdActor } from '../shared/admin-locks';
import {
  assertStillWith,
  assignable,
  assignedTo,
  holdForAssigning,
} from '../shared/assignees';
import {
  afterCursor,
  afterCursorOldestFirst,
  type Cursor,
  cursorTime,
  decodeCursor,
  encodeCursor,
  inOrderOf,
} from '../shared/cursor';
import { allOf, anywhere } from '../shared/list.dto';
import { changesInWords } from '../shared/words';
import { AdminTransactionsService } from '../transactions/admin-transactions.service';
import type {
  AdminTicketsQueryDto,
  AssignDto,
  UpdateTicketDto,
} from './admin-support.dto';

const TICKET = 'support_ticket';
const MESSAGES_SHOWN = 200;
const NOTES_SHOWN = 200;
const { CLOSED, OPEN, RESOLVED } = SupportTicketStatus;

const ROW = {
  customer: { select: { id: true, fullName: true, username: true } },
  assignee: { select: { id: true, name: true } },
} satisfies Prisma.SupportTicketInclude;
type Row = Prisma.SupportTicketGetPayload<{ include: typeof ROW }>;

const ID = Prisma.sql`t.id`;
/**
 * The queue's order, as parts read one after another: what waits for us, the most urgent first and in each priority the
 * longest wait first; then everything that does not, the newest first. Each part is one walk along an index of its own.
 */
const PARTS = [
  ...(['URGENT', 'HIGH', 'NORMAL', 'LOW'] as const).map((priority) => ({
    name: priority,
    where: Prisma.sql`t.status = 'OPEN' AND t.priority = ${priority}::"SupportTicketPriority"`,
    time: Prisma.sql`t.waiting_since`,
    after: afterCursorOldestFirst,
    order: Prisma.sql`t.waiting_since, t.id`,
  })),
  {
    name: null,
    where: Prisma.sql`t.status <> 'OPEN'`,
    time: Prisma.sql`t.last_message_at`,
    after: afterCursor,
    order: Prisma.sql`t.last_message_at DESC, t.id DESC`,
  },
];
type Place = { part: number; cursor: Cursor | null };

const notFound = () => new NotFoundException('Ticket not found');

/** The staff's side of support tickets. Nothing here moves money or changes an account. */
@Injectable()
export class AdminSupportService {
  private readonly logger = new Logger(AdminSupportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAudit,
    private readonly history: AdminAuditReader,
    private readonly transactions: AdminTransactionsService,
    private readonly notifications: NotificationService,
  ) {}

  // ---------------------------------------------------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------------------------------------------------

  /** The parts of PARTS from the cursor's on, until the page is full: at most five queries of at most `limit + 1` rows. */
  async list({ id: me }: AdminActor, query: AdminTicketsQueryDto) {
    const { limit } = query;
    const filters = filtersFor(query, me);
    const from = placeOf(query.cursor);
    const found: (Cursor & { part: number })[] = [];
    for (
      let part = from.part;
      part < PARTS.length && found.length <= limit;
      part++
    ) {
      const { name, where, time, after, order } = PARTS[part];
      if (!mayHold(name, query)) continue;
      const rows = await this.prisma.$queryRaw<Cursor[]>`
        SELECT t.id, ${cursorTime(time)} AS at FROM support_tickets t
        WHERE ${allOf([where, after(part === from.part ? from.cursor : null, time, ID), ...filters])}
        ORDER BY ${order} LIMIT ${limit + 1 - found.length}`;
      found.push(...rows.map((row) => ({ ...row, part })));
    }
    const page = found.slice(0, limit);
    const last = page.at(-1);
    const tickets = await this.prisma.supportTicket.findMany({
      where: { id: { in: page.map(({ id }) => id) } },
      include: ROW,
    });
    const now = new Date();
    return {
      data: inOrderOf(page, tickets).map((ticket) => ticketRow(ticket, now)),
      nextCursor:
        found.length > limit && last
          ? `${last.part}.${encodeCursor(last)}`
          : null,
    };
  }

  /** Of the tickets that wait for us. Index support_tickets_queue_idx. */
  async summary({ id: me }: AdminActor) {
    const [row] = await this.prisma.$queryRaw<
      {
        open: number;
        urgent: number;
        unassigned: number;
        mine: number;
        oldestWaitingAt: Date | null;
      }[]
    >`
      SELECT count(*)::int AS open, count(*) FILTER (WHERE priority = 'URGENT')::int AS urgent,
        count(*) FILTER (WHERE assignee_id IS NULL)::int AS unassigned,
        count(*) FILTER (WHERE assignee_id = ${me}::uuid)::int AS mine,
        min(waiting_since) AS "oldestWaitingAt"
      FROM support_tickets WHERE status = 'OPEN'`;
    return {
      ...row,
      oldestWaitingAt: row.oldestWaitingAt?.toISOString() ?? null,
    };
  }

  countOpen(): Promise<number> {
    return this.prisma.supportTicket.count({ where: { status: OPEN } });
  }

  assignees() {
    return assignable(this.prisma, ['support:view', 'support:manage']);
  }

  /**
   * The newest messages, oldest first; `messagesBefore` asks for the ones before them. Nothing here comes from a compliance
   * case: `referredAt` is the ticket's own, set when support referred it, and null for who may not be told (maySeeReferrals).
   */
  async get({ permissions }: AdminActor, id: string, before?: number) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id },
      include: {
        ...ROW,
        customer: {
          select: {
            ...ROW.customer.select,
            accountStatus: true,
            deletedAt: true,
          },
        },
        messages: {
          where: before === undefined ? {} : { sequence: { lt: before } },
          orderBy: { sequence: 'desc' },
          take: MESSAGES_SHOWN,
          include: { admin: { select: { name: true } } },
        },
        notes: {
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: NOTES_SHOWN,
          include: { admin: { select: { name: true } } },
        },
      },
    });
    if (!ticket) throw notFound();
    const [transaction, staffSteps] = await Promise.all([
      holds(permissions, 'transactions:view') ? this.linked(ticket) : null,
      this.history.historyOf(permissions, TICKET, id),
    ]);
    const messages = ticket.messages.reverse();
    const first = messages.at(0)?.sequence ?? 1;
    const { customer } = ticket;
    return {
      ...ticketRow(ticket, new Date()),
      customer: {
        id: customer.id,
        fullName: customer.fullName,
        username: customer.username,
        status: customer.accountStatus,
        deleted: customer.deletedAt !== null,
      },
      transaction,
      messageCount: ticket.messageCount,
      referredAt: maySeeReferrals(permissions) ? iso(ticket.referredAt) : null,
      firstReplyAt: iso(ticket.firstReplyAt),
      resolvedAt: iso(ticket.resolvedAt),
      closedAt: iso(ticket.closedAt),
      messages: messages.map((message) => ({
        id: message.id,
        from:
          message.adminId === null ? ('CUSTOMER' as const) : ('STAFF' as const),
        author: message.admin?.name ?? null,
        message: message.body,
        createdAt: message.createdAt.toISOString(),
      })),
      messagesBefore: first > 1 ? first : null,
      notes: ticket.notes.reverse().map((note) => ({
        id: note.id,
        author: note.admin.name,
        note: note.body,
        createdAt: note.createdAt.toISOString(),
      })),
      history: withCustomerSteps(ticket, staffSteps),
    };
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // Acting
  // ---------------------------------------------------------------------------------------------------------------------

  /**
   * Answers the customer, and takes the ticket when nobody has it. Two staff answering at once write one after the other. The
   * customer is told once for each answer that there is one, never what it says.
   */
  async reply(context: SignedInContext, id: string, key: string, text: string) {
    const { actor } = context;
    const { messageId, customerId } = await this.prisma.$transaction(
      async (tx) => {
        const ticket = await this.lock(tx, context, id);
        const written = {
          adminId: actor.id,
          text,
          requestKey: `${actor.id}:${key}`,
        };
        const { customerId } = ticket;
        const earlier = await earlierMessage(tx, id, written);
        if (earlier) return { messageId: earlier.id, customerId };
        const now = new Date();
        assertNotClosed(ticket, now);
        const message = await addMessage(tx, ticket, written, now);
        await this.audit.record(tx, context, {
          action: 'support_ticket.replied',
          resource: TICKET,
          resourceId: id,
          description: `Answered ${ticket.number}`,
          changes: [
            ...changed('status', ticket.status, 'WAITING_CUSTOMER'),
            ...(ticket.assigneeId === null
              ? [{ field: 'assignee', before: null, after: actor.name }]
              : []),
          ],
        });
        return { messageId: message.id, customerId };
      },
    );
    // Also when this was the same request again: the first one may have died before it got here. The notice is sent once.
    await bestEffort(
      this.logger,
      `Support notice for message ${messageId}`,
      () =>
        this.notifications.notify({
          kind: 'support.replied',
          userId: customerId,
          supportMessageId: messageId,
        }),
    );
    return this.get(actor, id);
  }

  /** For staff alone, at any time: also on a closed ticket. */
  async note(context: SignedInContext, id: string, key: string, text: string) {
    const { actor } = context;
    const requestKey = `${actor.id}:${key}`;
    const body = maskCardNumbers(text);
    await this.prisma.$transaction(async (tx) => {
      const ticket = await this.lock(tx, context, id);
      const earlier = await tx.supportNote.findUnique({
        where: { requestKey },
      });
      if (earlier) {
        if (earlier.ticketId !== id || earlier.body !== body) {
          throw keyUsedForSomethingElse();
        }
        return;
      }
      await tx.supportNote.create({
        data: { ticketId: id, adminId: actor.id, body, requestKey },
      });
      await this.touch(tx, id, {});
      await this.audit.record(tx, context, {
        action: 'support_ticket.note_added',
        resource: TICKET,
        resourceId: id,
        description: `Wrote a note on ${ticket.number}`,
      });
    });
    return this.get(actor, id);
  }

  async assign(
    context: SignedInContext,
    id: string,
    { adminId, currentAdminId }: AssignDto,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const { assertMayWork } = await holdForAssigning(
        tx,
        context,
        adminId,
        'support:manage',
      );
      assertMayWork('support:view', 'support:manage');
      const ticket = await lockTicket(tx, id);
      if (!ticket) throw notFound();
      assertNotClosed(ticket, new Date());
      assertStillWith(ticket.assigneeId, currentAdminId);
      if (ticket.assigneeId === adminId) return;
      const names = await namesOf(tx, [ticket.assigneeId, adminId]);
      await this.touch(tx, id, { assigneeId: adminId });
      await this.audit.record(tx, context, {
        action: 'support_ticket.assigned',
        resource: TICKET,
        resourceId: id,
        description: adminId
          ? `Gave ${ticket.number} to ${names.get(adminId)}`
          : `Put ${ticket.number} back for anybody`,
        changes: changed(
          'assignee',
          names.get(ticket.assigneeId) ?? null,
          names.get(adminId) ?? null,
        ),
      });
    });
    return this.get(context.actor, id);
  }

  async update(
    context: SignedInContext,
    id: string,
    { priority, category, reason }: UpdateTicketDto,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const ticket = await this.lock(tx, context, id);
      const changes = [
        ...changed('priority', ticket.priority, priority),
        ...changed('category', ticket.category, category),
      ];
      if (changes.length === 0) {
        throw conflict('The ticket is like this already.');
      }
      await this.touch(tx, id, { priority, category });
      await this.audit.record(tx, context, {
        action: 'support_ticket.updated',
        resource: TICKET,
        resourceId: id,
        description: `Changed ${ticket.number}: ${changesInWords(changes)}`,
        reason,
        changes,
      });
    });
    return this.get(context.actor, id);
  }

  /** A message the page has not shown stops this, when the page says how many it showed: nobody's last question is lost. */
  async resolve(context: SignedInContext, id: string, messageCount?: number) {
    await this.prisma.$transaction(async (tx) => {
      const ticket = await this.lock(tx, context, id);
      const now = new Date();
      assertNotClosed(ticket, now);
      if (messageCount !== undefined && messageCount !== ticket.messageCount) {
        throw conflict('There is a new message. Read it first.');
      }
      if (ticket.status === RESOLVED) {
        throw conflict('This ticket is resolved already.');
      }
      await this.touch(tx, id, {
        status: RESOLVED,
        resolvedAt: now,
        waitingSince: null,
      });
      await this.audit.record(tx, context, {
        action: 'support_ticket.resolved',
        resource: TICKET,
        resourceId: id,
        description: `Resolved ${ticket.number}`,
        changes: changed('status', ticket.status, RESOLVED),
      });
    });
    return this.get(context.actor, id);
  }

  /**
   * Makes a compliance case of the ticket, once. The answer is the ticket and says nothing of the case, so support never learns
   * what becomes of it. The customer is told nothing.
   */
  async refer(context: SignedInContext, id: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      const ticket = await this.lock(tx, context, id);
      if (ticket.referredAt !== null) {
        throw conflict('This ticket was referred to compliance already.');
      }
      await this.touch(tx, id, { referredAt: new Date() });
      await this.audit.record(tx, context, {
        action: REFERRED,
        resource: TICKET,
        resourceId: id,
        description: `Referred ${ticket.number} to compliance`,
        reason,
      });
      await openCase(tx, this.audit, context, {
        type: 'OTHER',
        severity: 'MEDIUM',
        source: 'SUPPORT',
        title: `Support ticket ${ticket.number}`,
        details: reason,
        customerId: ticket.customerId,
        dueAt: null,
        links: [{ kind: 'TICKET', id, transactionKind: null }],
        requestKey: `ticket:${id}`,
      });
    });
    return this.get(context.actor, id);
  }

  // ---------------------------------------------------------------------------------------------------------------------

  private async lock(
    tx: Prisma.TransactionClient,
    { actor }: SignedInContext,
    id: string,
  ): Promise<SupportTicket> {
    await holdActor(tx, actor, 'support:manage');
    const ticket = await lockTicket(tx, id);
    if (!ticket) throw notFound();
    return ticket;
  }

  /** Prisma moves `updated_at` with it, also when nothing else changes: a note has been written. */
  private async touch(
    tx: Prisma.TransactionClient,
    id: string,
    data: Prisma.SupportTicketUncheckedUpdateInput,
  ): Promise<void> {
    await tx.supportTicket.update({
      where: { id },
      data: { updatedAt: new Date(), ...data },
    });
  }

  private async linked({ transactionKind, transactionId }: SupportTicket) {
    if (!transactionKind || !transactionId) return null;
    const [row] = await this.transactions.load([
      { kind: transactionKind, id: transactionId },
    ]);
    if (!row) return null;
    const { kind, id, reference, type, status, amount, currency } = row;
    return { kind, id, reference, type, status, amount, currency };
  }
}

const iso = (time: Date | null) => time?.toISOString() ?? null;

function ticketRow(ticket: Row, now: Date) {
  return {
    id: ticket.id,
    number: ticket.number,
    subject: ticket.subject,
    category: ticket.category,
    priority: ticket.priority,
    status: statusNow(ticket, now),
    customer: ticket.customer,
    assignee: ticket.assignee,
    waitingSince: iso(ticket.waitingSince),
    lastMessageAt: ticket.lastMessageAt.toISOString(),
    createdAt: ticket.createdAt.toISOString(),
    updatedAt: (ticket.updatedAt ?? ticket.createdAt).toISOString(),
  };
}

/** What staff did, from the audit log, between what the customer and the clock did, from the ticket's own times. */
function withCustomerSteps(
  ticket: SupportTicket,
  steps: readonly HistoryStep[],
): HistoryStep[] {
  return [
    {
      at: ticket.createdAt.toISOString(),
      label: 'Opened by the customer',
      detail: null,
    },
    ...steps,
    ...(ticket.closedAt
      ? [
          {
            at: ticket.closedAt.toISOString(),
            label: ticket.closedByCustomer
              ? 'Closed by the customer'
              : 'Closed by itself, 7 days after it was resolved',
            detail: null,
          },
        ]
      : []),
  ];
}

function assertNotClosed(ticket: SupportTicket, now: Date): void {
  if (statusNow(ticket, now) === CLOSED) {
    throw conflict('This ticket is closed.');
  }
}

const changed = (
  field: string,
  before: string | null,
  after: string | null | undefined,
): AuditChange[] =>
  after === undefined || after === before ? [] : [{ field, before, after }];

async function namesOf(
  tx: Prisma.TransactionClient,
  ids: readonly (string | null)[],
): Promise<ReadonlyMap<string | null, string>> {
  const admins = await tx.adminUser.findMany({
    where: { id: { in: ids.filter((id) => id !== null) } },
    select: { id: true, name: true },
  });
  return new Map(admins.map(({ id, name }) => [id, name]));
}

/** "<part>.<cursor within it>" */
function placeOf(text: string | undefined): Place {
  if (text === undefined) return { part: 0, cursor: null };
  const [, part, cursor] = /^([0-4])\.([A-Za-z0-9_-]+)$/.exec(text) ?? [];
  if (cursor === undefined) {
    throw new BadRequestException('cursor is not valid');
  }
  return { part: Number(part), cursor: decodeCursor(cursor) };
}

/** Whether a part of the queue can hold anything these filters ask for. `name`: its priority, or null for what is not open. */
function mayHold(
  name: SupportTicketPriority | null,
  { status, priority }: AdminTicketsQueryDto,
): boolean {
  if (name === null) return status !== OPEN;
  return (
    (status === undefined || status === OPEN) &&
    (priority === undefined || priority === name)
  );
}

function filtersFor(query: AdminTicketsQueryDto, me: string): Prisma.Sql[] {
  const { status, priority, category, assignee, search } = query;
  return [
    ...(status
      ? [Prisma.sql`t.status = ${status}::"SupportTicketStatus"`]
      : []),
    ...(priority
      ? [Prisma.sql`t.priority = ${priority}::"SupportTicketPriority"`]
      : []),
    ...(category
      ? [Prisma.sql`t.category = ${category}::"SupportTicketCategory"`]
      : []),
    ...assignedTo(Prisma.sql`t.assignee_id`, assignee, me),
    ...(query.customerId
      ? [Prisma.sql`t.customer_id = ${query.customerId}::uuid`]
      : []),
    ...(query.transactionKind
      ? [
          Prisma.sql`t.transaction_kind = ${query.transactionKind}::"TransactionKind"`,
        ]
      : []),
    ...(query.transactionId
      ? [Prisma.sql`t.transaction_id = ${query.transactionId}::uuid`]
      : []),
    ...(search === undefined
      ? []
      : [
          // A UNION, not an OR over two tables: each part then has its own index.
          Prisma.sql`t.id IN (SELECT id FROM support_tickets WHERE number = ${search.toUpperCase()}
            UNION SELECT id FROM support_tickets WHERE subject ILIKE ${anywhere(search)}
            UNION SELECT found.id FROM support_tickets found JOIN users u ON u.id = found.customer_id WHERE ${customerSearch(search)})`,
        ]),
  ];
}
