import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  type ComplianceCase,
  ComplianceCaseStatus,
  ComplianceCaseType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { maskCardNumbers } from '../../../utils/card-number.util';
import { maskPersonalText } from '../../../utils/text.util';
import { keyUsedForSomethingElse } from '../../support/ticket-writes';
import { type AdminActor, type SignedInContext } from '../access/admin-access';
import { isSteppedUp } from '../access/admin.guard';
import { holds, type Permission } from '../access/permissions';
import { AdminAuditReader } from '../audit/admin-audit.reader';
import { AdminAudit, type AuditChange } from '../audit/admin-audit.service';
import { customerSearch } from '../customers/customer-search';
import { AdminProposals } from '../proposals/admin-proposals.service';
import { conflict, forbidden, stepUpRequired } from '../shared/admin-errors';
import { holdActor } from '../shared/admin-locks';
import {
  assertStillWith,
  assignable,
  assignedTo,
  holdForAssigning,
} from '../shared/assignees';
import {
  afterCursor,
  type Cursor,
  cursorTime,
  decodeCursor,
  inOrderOf,
  pageOf,
} from '../shared/cursor';
import { allOf, anywhere, readTime } from '../shared/list.dto';
import type { AssignDto } from '../support/admin-support.dto';
import type {
  AdminCasesQueryDto,
  CaseLinkDto,
  CloseCaseDto,
  OpenCaseDto,
  ReportCaseDto,
  UpdateCaseDto,
} from './admin-compliance.dto';
import { CaseLinks, resolveLink } from './case-links';
import {
  CASE_AUDIT,
  CASE_LINK_AUDIT,
  CASE_PROPOSAL,
  caseNotFound,
  ifVisible,
  maySeeRestricted,
  REPORTS,
  visibleCases,
  visibleCasesWhere,
} from './case-visibility';
import { caseClosed, closeCase, lockCase } from './close-case';
import { marksOf, openCase } from './open-case';

const { SUSPICIOUS_ACTIVITY } = ComplianceCaseType;
const { CLOSED } = ComplianceCaseStatus;
const WORK: readonly Permission[] = ['compliance:view', 'compliance:manage'];
const NOTES_SHOWN = 200;
const TIME = Prisma.sql`c.created_at`;
const OVERDUE = Prisma.sql`(c.due_at < now() AND c.status <> 'CLOSED')`;

const ROW = {
  customer: { select: { id: true, fullName: true, username: true } },
  assignee: { select: { id: true, name: true } },
} satisfies Prisma.ComplianceCaseInclude;
type Row = Prisma.ComplianceCaseGetPayload<{ include: typeof ROW }>;

const needsOf = ({
  restricted,
}: Pick<ComplianceCase, 'restricted'>): Permission[] =>
  restricted ? [...WORK, REPORTS] : [...WORK];

/**
 * Compliance cases (D-035). They move no money and change no account. Every way to a case goes through case-visibility.ts: who
 * may not know of one gets what an id that never existed gets. Nothing about a case is ever sent to a customer.
 */
@Injectable()
export class AdminComplianceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAudit,
    private readonly history: AdminAuditReader,
    private readonly proposals: AdminProposals,
    private readonly links: CaseLinks,
  ) {}

  // ---------------------------------------------------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------------------------------------------------

  async list({ id: me, permissions }: AdminActor, query: AdminCasesQueryDto) {
    const { limit } = query;
    // Nothing to look for, and how long looking took would depend on cases they may not know of.
    if (query.type === SUSPICIOUS_ACTIVITY && !maySeeRestricted(permissions)) {
      return { data: [], nextCursor: null };
    }
    const where = allOf([
      visibleCases(permissions),
      afterCursor(decodeCursor(query.cursor), TIME, Prisma.sql`c.id`),
      ...filtersFor(query, me),
    ]);
    const found = await this.prisma.$queryRaw<Cursor[]>`
      SELECT c.id, ${cursorTime(TIME)} AS at FROM compliance_cases c WHERE ${where}
      ORDER BY c.created_at DESC, c.id DESC LIMIT ${limit + 1}`;
    const { rows, nextCursor } = pageOf(found, limit);
    const cases = await this.prisma.complianceCase.findMany({
      where: {
        id: { in: rows.map(({ id }) => id) },
        ...visibleCasesWhere(permissions),
      },
      include: ROW,
    });
    return { data: inOrderOf(rows, cases).map(caseRow), nextCursor };
  }

  /** Of the cases that are not closed, and that this admin may know of. */
  async summary({ id: me, permissions }: AdminActor) {
    const [row] = await this.prisma.$queryRaw<
      { open: number; overdue: number; unassigned: number; mine: number }[]
    >`
      SELECT count(*)::int AS open, count(*) FILTER (WHERE ${OVERDUE})::int AS overdue,
        count(*) FILTER (WHERE c.assignee_id IS NULL)::int AS unassigned,
        count(*) FILTER (WHERE c.assignee_id = ${me}::uuid)::int AS mine
      FROM compliance_cases c WHERE c.status <> 'CLOSED' AND ${visibleCases(permissions)}`;
    return row;
  }

  countOpen(permissions: readonly string[]): Promise<number> {
    return this.prisma.complianceCase.count({
      where: { status: { not: CLOSED }, ...visibleCasesWhere(permissions) },
    });
  }

  /** Who can be given a case: for the list, anybody who works them; for one case, only who may know of it. */
  async assignees({ permissions }: AdminActor, id?: string) {
    if (id === undefined) return assignable(this.prisma, WORK);
    const found = ifVisible(
      await this.prisma.complianceCase.findUnique({ where: { id } }),
      permissions,
    );
    return assignable(this.prisma, needsOf(found));
  }

  async get({ permissions }: AdminActor, id: string) {
    const found = await this.prisma.complianceCase.findFirst({
      where: { id, ...visibleCasesWhere(permissions) },
      include: {
        ...ROW,
        recordedBy: { select: { name: true } },
        notes: {
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: NOTES_SHOWN,
          include: { admin: { select: { name: true } } },
        },
      },
    });
    if (!found) throw caseNotFound();
    const [links, history, open] = await Promise.all([
      this.links.of(permissions, id),
      this.history.historyOf(CASE_AUDIT, id),
      this.proposals.openFor([id]),
    ]);
    const { reportAuthority, reportReference, reportedAt, recordedAt } = found;
    return {
      ...caseRow(found),
      details: found.details,
      links,
      notes: found.notes.reverse().map((note) => ({
        id: note.id,
        author: note.admin.name,
        note: note.body,
        createdAt: note.createdAt.toISOString(),
      })),
      history,
      report: reportedAt && {
        authority: reportAuthority,
        reference: reportReference,
        reportedAt: reportedAt.toISOString(),
        recordedBy: found.recordedBy?.name ?? null,
        recordedAt: iso(recordedAt),
      },
      needsTwoToClose: found.twoPersonClose,
      outcome: found.outcome,
      closeReason: found.closeReason,
      closedAt: iso(found.closedAt),
      openProposalId: open.get(id)?.id ?? null,
    };
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // Acting
  // ---------------------------------------------------------------------------------------------------------------------

  async open(
    context: SignedInContext,
    key: string,
    dto: OpenCaseDto,
  ): Promise<{ id: string }> {
    const { actor } = context;
    assertMaySetType(actor, dto.type);
    const requestKey = `${actor.id}:${key}`;
    return this.prisma.$transaction(async (tx) => {
      const permissions = await holdActor(tx, actor, 'compliance:manage');
      assertMaySetType({ permissions }, dto.type);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`compliance-case:${requestKey}`}, 0))`;
      const earlier = await tx.complianceCase.findUnique({
        where: { requestKey },
        select: { id: true, title: true, details: true },
      });
      if (earlier) {
        if (
          earlier.title !== maskCardNumbers(dto.title) ||
          earlier.details !== maskCardNumbers(dto.details)
        ) {
          throw keyUsedForSomethingElse();
        }
        return { id: earlier.id };
      }
      const customerId = dto.customerId ?? null;
      if (
        customerId !== null &&
        !(await tx.user.findUnique({
          where: { id: customerId },
          select: { id: true },
        }))
      ) {
        throw new NotFoundException('Customer not found');
      }
      const links: Awaited<ReturnType<typeof resolveLink>>[] = [];
      for (const link of dto.links ?? []) {
        links.push(await resolveLink(tx, permissions, link));
      }
      return openCase(tx, this.audit, context, {
        type: dto.type,
        severity: dto.severity,
        source: dto.source,
        title: dto.title,
        details: dto.details,
        customerId,
        dueAt: dto.dueAt ? readTime(dto.dueAt, 'dueAt') : null,
        links,
        requestKey,
      });
    });
  }

  /** At any time, also on a closed case: what is known later belongs with it. */
  async note(context: SignedInContext, id: string, key: string, text: string) {
    const { actor } = context;
    const requestKey = `${actor.id}:${key}`;
    const body = maskCardNumbers(text);
    await this.prisma.$transaction(async (tx) => {
      const { found } = await this.lock(tx, context, id);
      const earlier = await tx.complianceCaseNote.findUnique({
        where: { requestKey },
      });
      if (earlier) {
        if (earlier.caseId !== id || earlier.body !== body) {
          throw keyUsedForSomethingElse();
        }
        return;
      }
      await tx.complianceCaseNote.create({
        data: { caseId: id, adminId: actor.id, body, requestKey },
      });
      await this.touch(tx, found, {});
      await this.record(tx, context, found, {
        action: 'note_added',
        description: `Wrote a note on ${found.number}`,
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
      const { permissions, assertMayWork } = await holdForAssigning(
        tx,
        context,
        adminId,
        'compliance:manage',
      );
      const found = ifVisible(await lockCase(tx, id), permissions);
      assertNotClosed(found);
      assertMayWork(...needsOf(found));
      assertStillWith(found.assigneeId, currentAdminId);
      if (found.assigneeId === adminId) return;
      const [before, after] = await Promise.all(
        [found.assigneeId, adminId].map(async (one) =>
          one === null
            ? null
            : ((await tx.adminUser.findUnique({ where: { id: one } }))?.name ??
              null),
        ),
      );
      await this.touch(tx, found, { assigneeId: adminId });
      await this.record(tx, context, found, {
        action: 'assigned',
        description: after
          ? `Gave ${found.number} to ${after}`
          : `Put ${found.number} back for anybody`,
        changes: [{ field: 'assignee', before, after }],
      });
    });
    return this.get(context.actor, id);
  }

  /**
   * A change of type is more than the others. To suspicious activity, it needs compliance:reports and a fresh code, hides the
   * case from that moment, with all that was ever written about it, and takes it from an assignee who may not know of it. Any
   * change of type ends a proposal to close: what was proposed is not what is there any more.
   */
  async update(context: SignedInContext, id: string, dto: UpdateCaseDto) {
    const { type, status, severity, reason } = dto;
    // Before anything is looked up: the same answer whatever the id.
    if (type) assertMaySetType(context.actor, type);
    const dueAt = dto.dueAt ? readTime(dto.dueAt, 'dueAt') : dto.dueAt;
    await this.prisma.$transaction(async (tx) => {
      const { found, permissions } = await this.lock(tx, context, id);
      if (type) assertMaySetType({ permissions }, type);
      assertNotClosed(found);
      const isNewType = type !== undefined && type !== found.type;
      if (
        isNewType &&
        [type, found.type].includes(SUSPICIOUS_ACTIVITY) &&
        !isSteppedUp(context.actor, new Date())
      ) {
        throw stepUpRequired();
      }
      const unassign =
        type === SUSPICIOUS_ACTIVITY && (await hasBlindAssignee(tx, found));
      const changes = [
        ...changed('type', found.type, type),
        ...changed('status', found.status, status),
        ...changed('severity', found.severity, severity),
        ...changed(
          'dueAt',
          iso(found.dueAt),
          dueAt instanceof Date ? dueAt.toISOString() : dueAt,
        ),
      ];
      if (changes.length === 0) {
        throw conflict('The case is like this already.');
      }
      await this.touch(tx, found, {
        type,
        status,
        severity,
        dueAt,
        ...(type ? marksOf(type) : {}),
        ...(unassign ? { assigneeId: null } : {}),
      });
      if (isNewType) {
        await this.proposals.endOpenFor(tx, context, CASE_PROPOSAL, id);
      }
      await this.record(tx, context, found, {
        action: 'updated',
        description: `Changed ${found.number}: ${changes.map(({ field, before, after }) => `${field} from ${String(before ?? 'none')} to ${String(after ?? 'none')}`).join(', ')}${unassign ? '. Taken from its assignee, who may not see it' : ''}`,
        reason,
        changes,
      });
    });
    return this.get(context.actor, id);
  }

  async link(context: SignedInContext, id: string, dto: CaseLinkDto) {
    if (dto.kind === 'CASE' && dto.id === id) {
      throw new BadRequestException(['A case cannot be linked to itself']);
    }
    await this.prisma.$transaction(async (tx) => {
      const { found, permissions } = await this.lock(tx, context, id);
      assertNotClosed(found);
      const target = await resolveLink(tx, permissions, dto);
      const { kind, transactionKind } = target;
      const added = await tx.complianceCaseLink.createManyAndReturn({
        data: [
          {
            caseId: id,
            kind,
            recordId: target.id,
            transactionKind,
            addedById: context.actor.id,
          },
        ],
        skipDuplicates: true,
        select: { id: true },
      });
      for (const link of added) {
        if (kind === 'CASE') {
          // Neither case says so in its history, and neither's `updatedAt` moves: whoever may see only one of the two would
          // learn that there is another. The link itself, with its date, shows on both to whoever may see both.
          await this.audit.record(tx, context, {
            action: 'compliance_case.linked',
            resource: CASE_LINK_AUDIT,
            resourceId: link.id,
            description: `Linked another case to ${found.number}`,
          });
          continue;
        }
        await this.touch(tx, found, {});
        await this.record(tx, context, found, {
          action: 'linked',
          description: `Linked ${LINKED[kind]} to ${found.number}`,
        });
      }
    });
    return this.get(context.actor, id);
  }

  /** What was reported, where and when. It can be corrected until the case is closed; the audit log keeps both. */
  async report(
    context: SignedInContext,
    id: string,
    { authority, reference, reportedAt: text }: ReportCaseDto,
  ) {
    const reportedAt = readTime(text, 'reportedAt');
    if (reportedAt > new Date()) {
      throw new BadRequestException(['reportedAt must not be in the future']);
    }
    await this.prisma.$transaction(async (tx) => {
      const { found } = await this.lock(tx, context, id);
      assertNotClosed(found);
      if (found.type !== SUSPICIOUS_ACTIVITY) {
        throw conflict('Only a suspicious-activity case has a report.');
      }
      await this.touch(tx, found, {
        reportAuthority: authority,
        reportReference: reference,
        reportedAt,
        recordedById: context.actor.id,
        recordedAt: new Date(),
      });
      await this.record(tx, context, found, {
        action: 'report_recorded',
        description: `Recorded the report of ${found.number}`,
        changes: [
          ...changed('authority', found.reportAuthority, authority),
          ...changed('reference', found.reportReference, reference),
          ...changed(
            'reportedAt',
            iso(found.reportedAt),
            reportedAt.toISOString(),
          ),
        ],
      });
    });
    return this.get(context.actor, id);
  }

  /** At once, or as a proposal for a case that ever was about suspicious activity or sanctions. */
  async close(
    context: SignedInContext,
    id: string,
    { outcome, reason: typed }: CloseCaseDto,
  ): Promise<{ proposalId: string | null }> {
    const reason = maskPersonalText(maskCardNumbers(typed));
    const needsTwo = await this.prisma.$transaction(async (tx) => {
      const { found } = await this.lock(tx, context, id);
      assertNotClosed(found);
      if (found.twoPersonClose) return true;
      await this.audit.record(
        tx,
        context,
        await closeCase(tx, found, {
          outcome,
          reason,
          adminId: context.actor.id,
        }),
      );
      return false;
    });
    if (!needsTwo) return { proposalId: null };
    const { id: proposalId } = await this.proposals.propose(
      context,
      'CLOSE_CASE',
      { caseId: id, outcome },
      reason,
    );
    return { proposalId };
  }

  // ---------------------------------------------------------------------------------------------------------------------

  /**
   * The start of every write: the admin as they are now, the case's proposal lock (an approval to close it goes before or
   * after, never between), then the case, if this admin may know of it.
   */
  private async lock(
    tx: Prisma.TransactionClient,
    { actor }: SignedInContext,
    id: string,
  ): Promise<{ found: ComplianceCase; permissions: readonly string[] }> {
    const permissions = await holdActor(tx, actor, 'compliance:manage');
    await this.proposals.lockFor(tx, id);
    return {
      found: ifVisible(await lockCase(tx, id), permissions),
      permissions,
    };
  }

  /** `updated_at` moves with everything about a case, also when no other column changes: a note has been written. */
  private async touch(
    tx: Prisma.TransactionClient,
    { id }: ComplianceCase,
    data: Prisma.ComplianceCaseUncheckedUpdateInput,
  ): Promise<void> {
    await tx.complianceCase.update({
      where: { id },
      data: { updatedAt: new Date(), ...data },
    });
  }

  private record(
    tx: Prisma.TransactionClient,
    context: SignedInContext,
    { id }: ComplianceCase,
    entry: {
      action: string;
      description: string;
      reason?: string;
      changes?: readonly AuditChange[];
    },
  ): Promise<void> {
    return this.audit.record(tx, context, {
      ...entry,
      action: `compliance_case.${entry.action}`,
      resource: CASE_AUDIT,
      resourceId: id,
    });
  }
}

const LINKED: Record<Exclude<CaseLinkDto['kind'], 'CASE'>, string> = {
  TRANSACTION: 'a transaction',
  IDENTITY_CHECK: 'an identity check',
  TICKET: 'a support ticket',
};

const iso = (time: Date | null) => time?.toISOString() ?? null;

function caseRow(found: Row) {
  return {
    id: found.id,
    number: found.number,
    type: found.type,
    severity: found.severity,
    status: found.status,
    source: found.source,
    title: found.title,
    customer: found.customer,
    assignee: found.assignee,
    dueAt: iso(found.dueAt),
    createdAt: found.createdAt.toISOString(),
    updatedAt: (found.updatedAt ?? found.createdAt).toISOString(),
  };
}

/** Only who may see suspicious-activity cases makes one, or makes one of another case. */
function assertMaySetType(
  { permissions }: Pick<AdminActor, 'permissions'>,
  type: ComplianceCaseType,
): void {
  if (type === SUSPICIOUS_ACTIVITY && !maySeeRestricted(permissions)) {
    throw forbidden();
  }
}

function assertNotClosed({ status }: ComplianceCase): void {
  if (status === CLOSED) throw caseClosed();
}

const changed = (
  field: string,
  before: string | null,
  after: string | null | undefined,
): AuditChange[] =>
  after === undefined || after === before ? [] : [{ field, before, after }];

async function hasBlindAssignee(
  tx: Prisma.TransactionClient,
  { assigneeId }: ComplianceCase,
): Promise<boolean> {
  if (assigneeId === null) return false;
  const { role } = await tx.adminUser.findUniqueOrThrow({
    where: { id: assigneeId },
    select: { role: { select: { permissions: true } } },
  });
  return !holds(role.permissions, REPORTS);
}

function filtersFor(query: AdminCasesQueryDto, me: string): Prisma.Sql[] {
  const { type, severity, status, search, ticketId } = query;
  const linkedTo = (condition: Prisma.Sql) =>
    Prisma.sql`c.id IN (SELECT l.case_id FROM compliance_case_links l WHERE ${condition})`;
  const transaction = [
    ...(query.transactionId
      ? [Prisma.sql`l.record_id = ${query.transactionId}::uuid`]
      : []),
    ...(query.transactionKind
      ? [
          Prisma.sql`l.transaction_kind = ${query.transactionKind}::"TransactionKind"`,
        ]
      : []),
  ];
  return [
    ...(type ? [Prisma.sql`c.type = ${type}::"ComplianceCaseType"`] : []),
    ...(severity
      ? [Prisma.sql`c.severity = ${severity}::"ComplianceCaseSeverity"`]
      : []),
    ...(status
      ? [Prisma.sql`c.status = ${status}::"ComplianceCaseStatus"`]
      : []),
    ...assignedTo(Prisma.sql`c.assignee_id`, query.assignee, me),
    ...(query.overdue
      ? [
          query.overdue === 'true'
            ? OVERDUE
            : Prisma.sql`${OVERDUE} IS NOT TRUE`,
        ]
      : []),
    ...(query.customerId
      ? [Prisma.sql`c.customer_id = ${query.customerId}::uuid`]
      : []),
    ...(transaction.length
      ? [linkedTo(allOf([Prisma.sql`l.kind = 'TRANSACTION'`, ...transaction]))]
      : []),
    ...(ticketId
      ? [
          linkedTo(
            Prisma.sql`l.kind = 'TICKET' AND l.record_id = ${ticketId}::uuid`,
          ),
        ]
      : []),
    ...(search === undefined
      ? []
      : [
          // A UNION, not an OR over two tables: each part then has its own index.
          Prisma.sql`c.id IN (SELECT id FROM compliance_cases WHERE number = ${search.toUpperCase()}
            UNION SELECT id FROM compliance_cases WHERE title ILIKE ${anywhere(search)}
            UNION SELECT found.id FROM compliance_cases found JOIN users u ON u.id = found.customer_id WHERE ${customerSearch(search)})`,
        ]),
  ];
}
