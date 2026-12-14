import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  type AdminProposal,
  AdminProposalStatus,
  AdminStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { uniqueViolationFields } from '../../../utils/prisma-error.util';
import { maskPersonalText } from '../../../utils/text.util';
import type { AdminActor, SignedInContext } from '../access/admin-access';
import { holds, permissionLabel } from '../access/permissions';
import { codesInWords } from '../shared/words';
import { AdminAudit, type AuditChange } from '../audit/admin-audit.service';
import { visibleProposals } from '../compliance/case-visibility';
import { conflict, forbidden } from '../shared/admin-errors';
import { holdActor, holdAdmins } from '../shared/admin-locks';
import {
  afterCursor,
  type Cursor,
  cursorTime,
  decodeCursor,
  inOrderOf,
  pageOf,
} from '../shared/cursor';
import { allOf } from '../shared/list.dto';
import type { AdminProposalsQueryDto } from './admin-proposals.dto';
import { ProposalHandlers } from './proposal-handlers.service';
import {
  canonicalJson,
  isProposalKind,
  type PreparedAction,
  PROPOSAL_KIND_KEYS,
  PROPOSAL_KINDS,
  type ProposalKind,
} from './proposal-kinds';

export const PROPOSAL_LIFE_MS = 72 * 60 * 60 * 1000;

const { OPEN, APPROVED, REFUSED, WITHDRAWN, STALE, EXPIRED } =
  AdminProposalStatus;

const TIME = Prisma.sql`p.proposed_at`;
const ROW = {
  proposedBy: { select: { id: true, name: true } },
  decidedBy: { select: { id: true, name: true } },
  customer: { select: { id: true, fullName: true, username: true } },
} satisfies Prisma.AdminProposalInclude;
type Row = Prisma.AdminProposalGetPayload<{ include: typeof ROW }>;
/** A row whose kind this build knows. */
type Known<T extends { kind: string }> = T & { kind: ProposalKind };
const isKnown = <T extends { kind: string }>(row: T): row is Known<T> =>
  isProposalKind(row.kind);

const CHANGED = 'This changed since it was proposed. Look at it again.';
const DECIDED = 'This proposal was already decided.';

/** Why an open proposal ends without anybody having decided it. */
type Ending = {
  readonly status: typeof STALE | typeof EXPIRED;
  readonly message: string;
};
const expired: Ending = {
  status: EXPIRED,
  message: 'This proposal is older than 72 hours. Propose it again.',
};

/**
 * Two people for one action (docs-admin-design.md, section 6). What an action is, is its handler's business
 * (proposal-kinds.ts); who may do it, when, and that it happens once, is decided here for every kind.
 *
 * The provider is asked first, with nothing locked. Then one transaction takes, in this order: both admins' rows, roles and
 * sessions (shared/admin-locks.ts); the record's proposal lock; the proposal's row; the record's own locks, in the order of
 * utils/row-locks.util.ts. No customer path takes any of the first three.
 */
@Injectable()
export class AdminProposals {
  constructor(
    private readonly prisma: PrismaService,
    private readonly handlers: ProposalHandlers,
    private readonly audit: AdminAudit,
  ) {}

  // ---------------------------------------------------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------------------------------------------------

  async list(actor: AdminActor, query: AdminProposalsQueryDto) {
    const { limit } = query;
    const now = new Date();
    const kinds = visibleKinds(actor.permissions).filter(
      (kind) => query.kind === undefined || kind === query.kind,
    );
    const where = allOf([
      afterCursor(decodeCursor(query.cursor), TIME, Prisma.sql`p.id`),
      Prisma.sql`p.kind = ANY(${kinds}::text[])`,
      visibleProposals(actor.permissions),
      ...(query.status ? [hasStatus(query.status, now)] : []),
      ...(query.mine === 'true'
        ? [Prisma.sql`p.proposed_by_id = ${actor.id}::uuid`]
        : query.mine === 'false'
          ? [Prisma.sql`p.proposed_by_id <> ${actor.id}::uuid`]
          : []),
    ]);
    const found = await this.prisma.$queryRaw<Cursor[]>`
      SELECT p.id, ${cursorTime(TIME)} AS at FROM admin_proposals p WHERE ${where}
      ORDER BY p.proposed_at DESC, p.id DESC LIMIT ${limit + 1}`;
    const { rows, nextCursor } = pageOf(found, limit);
    const proposals = await this.prisma.adminProposal.findMany({
      where: { id: { in: rows.map(({ id }) => id) } },
      include: ROW,
    });
    return {
      data: inOrderOf(rows, proposals)
        .filter(isKnown)
        .map((row) => shown(row, actor, now)),
      nextCursor,
    };
  }

  async get(actor: AdminActor, id: string) {
    return shown(await this.find(actor, id), actor, new Date());
  }

  /** How many wait for a decision, among the kinds this admin can see. */
  async countOpen(permissions: readonly string[]): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM admin_proposals p
      WHERE p.status = 'OPEN' AND p.expires_at > ${new Date()}
        AND p.kind = ANY(${visibleKinds(permissions)}::text[]) AND ${visibleProposals(permissions)}`;
    return row.count;
  }

  /**
   * The open proposal of each record that has one; the oldest when several kinds are open on it. One query. Only for records
   * the caller may see.
   */
  async openFor(
    resourceIds: readonly string[],
  ): Promise<ReadonlyMap<string, { id: string; kinds: ProposalKind[] }>> {
    const open = await this.prisma.adminProposal.findMany({
      where: {
        status: OPEN,
        expiresAt: { gt: new Date() },
        resourceId: { in: [...resourceIds] },
      },
      orderBy: [{ proposedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, kind: true, resourceId: true },
    });
    const byRecord = new Map<string, { id: string; kinds: ProposalKind[] }>();
    for (const row of open.filter(isKnown)) {
      const first = byRecord.get(row.resourceId);
      if (first) first.kinds.push(row.kind);
      else byRecord.set(row.resourceId, { id: row.id, kinds: [row.kind] });
    }
    return byRecord;
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // Proposing
  // ---------------------------------------------------------------------------------------------------------------------

  async propose(
    context: SignedInContext,
    kind: ProposalKind,
    input: Prisma.JsonObject,
    reason: string,
  ) {
    const { propose } = PROPOSAL_KINDS[kind];
    if (!holds(context.actor.permissions, propose)) throw forbidden();
    const action = await this.handlers.byKind[kind].prepare(input);
    const { resource, resourceId } = action;
    const { id } = await this.prisma
      .$transaction(async (tx) => {
        const permissions = await holdActor(tx, context.actor, propose);
        await lockProposals(tx, resourceId);
        const inspection = await action.inspect(tx);
        const now = new Date();
        await tx.adminProposal.updateMany({
          where: {
            kind,
            resource,
            resourceId,
            status: OPEN,
            expiresAt: { lte: now },
          },
          data: { status: EXPIRED, decidedAt: now },
        });
        const { roleId } = await tx.adminUser.findUniqueOrThrow({
          where: { id: context.actor.id },
          select: { roleId: true },
        });
        const proposal = await tx.adminProposal.create({
          data: {
            kind,
            resource,
            resourceId,
            customerId: action.customerId,
            input: action.input,
            snapshot: inspection.snapshot,
            summary: inspection.summary,
            changes: inspection.changes.map((change) => ({
              ...change,
            })),
            reason: maskPersonalText(reason),
            proposedById: context.actor.id,
            proposedRoleId: roleId,
            proposedAt: now,
            expiresAt: new Date(now.getTime() + PROPOSAL_LIFE_MS),
          },
          select: { id: true },
        });
        await assertVisible(tx, permissions, proposal.id);
        await this.audit.record(tx, context, {
          action: 'proposal.created',
          resource: 'proposal',
          resourceId: proposal.id,
          description: `Proposed: ${inspection.summary}`,
          reason,
          changes: inspection.changes,
        });
        return proposal;
      })
      .catch((error: unknown) => {
        if (uniqueViolationFields(error)) {
          throw conflict('Somebody already proposed this. It is in Approvals.');
        }
        throw error;
      });
    return this.get(context.actor, id);
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // Deciding
  // ---------------------------------------------------------------------------------------------------------------------

  /**
   * Runs the proposal and marks it approved, in one transaction: either both happened or neither. If what the proposer saw
   * is not so any more, the proposal ends as STALE and nothing runs; that is committed, and answered with a 409.
   */
  async approve(context: SignedInContext, id: string, note: string | null) {
    const proposal = await this.find(context.actor, id);
    await this.assertMayDecide(context, proposal, 'approve');
    if (proposal.status !== OPEN) throw conflict(DECIDED);
    // Nothing is locked here. A clear "no" from the provider is a change; no clear answer throws, and changes nothing.
    const action = await this.handlers.byKind[proposal.kind]
      .prepare(proposal.input as Prisma.JsonObject)
      .catch(asChange);

    const outcome = await this.prisma
      .$transaction(async (tx) => {
        const current = await this.holdForDecision(tx, context, proposal);
        const now = new Date();
        const verdict =
          current.expiresAt <= now
            ? expired
            : await this.compare(tx, current, action);
        if ('status' in verdict) {
          await this.end(tx, context, current, verdict, now);
          return verdict;
        }
        const done = await verdict.action.run(tx, {
          proposalId: id,
          approverId: context.actor.id,
          reason: current.reason,
        });
        await this.decide(tx, current, context.actor.id, APPROVED, note, now);
        await this.audit.record(tx, context, done.audit);
        await this.audit.record(tx, context, {
          action: 'proposal.approved',
          resource: 'proposal',
          resourceId: id,
          description: `Approved: ${current.summary}`,
          reason: note ?? undefined,
          changes: [{ field: 'status', before: OPEN, after: APPROVED }],
        });
        return done;
      })
      .catch((error: unknown) => {
        // A unique index said it first: another path did this, or the like of it, while we were deciding. All undone.
        if (uniqueViolationFields(error)) throw conflict(CHANGED);
        throw error;
      });
    if ('status' in outcome) throw conflict(outcome.message);
    await outcome.afterCommit?.();
    return this.get(context.actor, id);
  }

  async refuse(context: SignedInContext, id: string, note: string) {
    const proposal = await this.find(context.actor, id);
    await this.assertMayDecide(context, proposal, 'refuse');
    const ended = await this.prisma.$transaction(async (tx) => {
      const { decide } = PROPOSAL_KINDS[proposal.kind];
      const permissions = await holdActor(tx, context.actor, decide);
      const current = await lockOpen(tx, proposal, permissions);
      const now = new Date();
      if (current.expiresAt <= now) {
        await this.end(tx, context, current, expired, now);
        return expired;
      }
      await this.decide(tx, current, context.actor.id, REFUSED, note, now);
      await this.audit.record(tx, context, {
        action: 'proposal.refused',
        resource: 'proposal',
        resourceId: id,
        description: `Refused: ${current.summary}`,
        reason: note,
        changes: [{ field: 'status', before: OPEN, after: REFUSED }],
      });
      return null;
    });
    if (ended) throw conflict(ended.message);
    return this.get(context.actor, id);
  }

  /** Only who proposed it. */
  async withdraw(context: SignedInContext, id: string) {
    const proposal = await this.find(context.actor, id);
    if (proposal.proposedById !== context.actor.id) {
      throw forbidden('Only the person who proposed this can withdraw it.');
    }
    await this.prisma.$transaction(async (tx) => {
      const permissions = await holdActor(
        tx,
        context.actor,
        PROPOSAL_KINDS[proposal.kind].propose,
      );
      const current = await lockOpen(tx, proposal, permissions);
      await tx.adminProposal.update({
        where: { id },
        data: { status: WITHDRAWN, decidedAt: new Date() },
      });
      await this.audit.record(tx, context, {
        action: 'proposal.withdrawn',
        resource: 'proposal',
        resourceId: id,
        description: `Withdrew: ${current.summary}`,
        changes: [{ field: 'status', before: OPEN, after: WITHDRAWN }],
      });
    });
    return this.get(context.actor, id);
  }

  /** For a change that a proposal on the record must not run beside. After holdActor, before the record's own locks. */
  lockFor(tx: Prisma.TransactionClient, resourceId: string): Promise<void> {
    return lockProposals(tx, resourceId);
  }

  /**
   * Ends the open proposals on a record that one admin has just settled another way. Call it after holdActor and before the
   * record's own locks: an approval of one of them then either finished first, or finds it ended.
   */
  async endOpenFor(
    tx: Prisma.TransactionClient,
    context: SignedInContext,
    resource: string,
    resourceId: string,
  ): Promise<void> {
    await lockProposals(tx, resourceId);
    const open = await tx.adminProposal.findMany({
      where: { resource, resourceId, status: OPEN },
    });
    const now = new Date();
    for (const row of open) {
      await this.end(
        tx,
        context,
        row,
        row.expiresAt <= now ? expired : { status: STALE, message: CHANGED },
        now,
      );
    }
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // The rules
  // ---------------------------------------------------------------------------------------------------------------------

  /** A kind the admin may not see, or that this build does not know, is not there. */
  private async find(actor: AdminActor, id: string): Promise<Known<Row>> {
    const row = await this.prisma.adminProposal.findUnique({
      where: { id },
      include: ROW,
    });
    if (
      !row ||
      !isKnown(row) ||
      !visibleKinds(actor.permissions).includes(row.kind) ||
      !(await isVisible(this.prisma, actor.permissions, id))
    ) {
      throw notFound();
    }
    return row;
  }

  /**
   * Said before anything is asked or locked, so that a wrong person costs the provider nothing. holdForDecision says both
   * again in the transaction, which is what counts.
   */
  private async assertMayDecide(
    context: SignedInContext,
    proposal: Known<AdminProposal>,
    verb: 'approve' | 'refuse',
  ): Promise<void> {
    const refuse = async (why: string, message?: string) => {
      await this.audit.recordRefusal(context, {
        action: `proposal.${verb}`,
        resource: 'proposal',
        resourceId: proposal.id,
        description: `Refused: ${why}`,
        result: 'denied',
      });
      throw forbidden(message);
    };
    const { decide } = PROPOSAL_KINDS[proposal.kind];
    if (!holds(context.actor.permissions, decide)) {
      await refuse(`needs the permission "${permissionLabel(decide)}"`);
    }
    if (isSamePerson(proposal, context.actor)) {
      await refuse('the same admin proposed it', SAME_PERSON);
    }
  }

  /**
   * Holds everything a decision rests on until the transaction ends: both admins as they are now, the record's proposal
   * lock, and the proposal, which must still be open. The proposer is judged here, under the same lock a change of staff
   * takes: one who was disabled, moved to another role, or whose role lost the permission has no say any more.
   */
  private async holdForDecision(
    tx: Prisma.TransactionClient,
    context: SignedInContext,
    proposal: Known<AdminProposal>,
  ): Promise<Known<AdminProposal> & { proposerStands: boolean }> {
    const { propose, decide } = PROPOSAL_KINDS[proposal.kind];
    const admins = await holdAdmins(tx, [
      context.actor.id,
      proposal.proposedById,
    ]);
    const permissions = await holdActor(tx, context.actor, decide);
    await lockProposals(tx, proposal.resourceId);
    const current = await lockOpen(tx, proposal, permissions);
    if (isSamePerson(current, context.actor)) throw forbidden(SAME_PERSON);
    const proposer = admins.get(current.proposedById);
    return {
      ...current,
      proposerStands:
        proposer?.status === AdminStatus.ACTIVE &&
        proposer.roleId === current.proposedRoleId &&
        holds(proposer.permissions, propose) &&
        (await isVisible(tx, proposer.permissions, proposal.id)),
    };
  }

  /** The action when everything is as the proposer saw it; else how the proposal ends. Locks the record. */
  private async compare(
    tx: Prisma.TransactionClient,
    current: Known<AdminProposal> & { proposerStands: boolean },
    action: PreparedAction | Changed,
  ): Promise<{ action: PreparedAction } | Ending> {
    if (!current.proposerStands) {
      return {
        status: STALE,
        message: 'Whoever proposed this may no longer do so. Propose it again.',
      };
    }
    if (action instanceof Changed) {
      return { status: STALE, message: action.message };
    }
    const seen = await action.inspect(tx).catch(asChange);
    if (seen instanceof Changed) {
      return { status: STALE, message: seen.message };
    }
    const same =
      action.resource === current.resource &&
      action.resourceId === current.resourceId &&
      canonicalJson(seen.snapshot) === canonicalJson(current.snapshot);
    return same ? { action } : { status: STALE, message: CHANGED };
  }

  private async decide(
    tx: Prisma.TransactionClient,
    { id }: AdminProposal,
    adminId: string,
    status: typeof APPROVED | typeof REFUSED,
    note: string | null,
    now: Date,
  ): Promise<void> {
    // Once: the row is locked, and the guard says it again.
    const { count } = await tx.adminProposal.updateMany({
      where: { id, status: OPEN },
      data: {
        status,
        decidedById: adminId,
        decidedAt: now,
        decisionNote: note && maskPersonalText(note),
      },
    });
    if (count !== 1) throw conflict(DECIDED);
  }

  private async end(
    tx: Prisma.TransactionClient,
    context: SignedInContext,
    { id, summary }: AdminProposal,
    { status, message }: Ending,
    now: Date,
  ): Promise<void> {
    await tx.adminProposal.update({
      where: { id },
      data: { status, decidedAt: now },
    });
    await this.audit.record(tx, context, {
      action: status === EXPIRED ? 'proposal.expired' : 'proposal.stale',
      resource: 'proposal',
      resourceId: id,
      description: `Ended without running: ${summary}. ${codesInWords(message)}`,
      result: 'failure',
      changes: [{ field: 'status', before: OPEN, after: status }],
    });
  }
}

const notFound = () => new NotFoundException('Proposal not found');

/** Beyond its kind: whether what it is about may be known to somebody with these permissions. */
async function isVisible(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  permissions: readonly string[],
  id: string,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT p.id FROM admin_proposals p WHERE p.id = ${id}::uuid AND ${visibleProposals(permissions)}`;
  return rows.length === 1;
}

async function assertVisible(
  tx: Prisma.TransactionClient,
  permissions: readonly string[],
  id: string,
): Promise<void> {
  if (!(await isVisible(tx, permissions, id))) throw notFound();
}

const SAME_PERSON =
  'You proposed this. Somebody else has to decide it, or you can withdraw it.';
const isSamePerson = (
  proposal: Pick<AdminProposal, 'proposedById'>,
  actor: Pick<AdminActor, 'id'>,
) => proposal.proposedById === actor.id;

/** The action is not possible any more, and why. A value, not a throw: how the proposal ended must be committed. */
class Changed {
  constructor(readonly message: string) {}
}

/** Only our own "this cannot be done": anything else is not knowledge that something changed. */
function asChange(error: unknown): Changed {
  if (!(error instanceof ConflictException)) throw error;
  return new Changed(error.message);
}

/** One proposal or approval about a record at a time, whatever its kind. */
async function lockProposals(
  tx: Prisma.TransactionClient,
  resourceId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`admin-proposal:${resourceId}`}, 0))`;
}

/** The proposal's row, locked and read again: still there for these permissions, and still open, or a conflict. */
async function lockOpen<T extends AdminProposal>(
  tx: Prisma.TransactionClient,
  { id, kind }: Known<T>,
  permissions: readonly string[],
): Promise<Known<AdminProposal>> {
  await tx.$queryRaw`SELECT id FROM admin_proposals WHERE id = ${id}::uuid FOR UPDATE`;
  await assertVisible(tx, permissions, id);
  const row = await tx.adminProposal.findUniqueOrThrow({ where: { id } });
  if (row.status !== OPEN) throw conflict(DECIDED);
  return { ...row, kind };
}

const visibleKinds = (permissions: readonly string[]): ProposalKind[] =>
  PROPOSAL_KIND_KEYS.filter((kind) => {
    const { view, decide } = PROPOSAL_KINDS[kind];
    return holds(permissions, view) || holds(permissions, decide);
  });

/** An open proposal past its time has ended, whether or not anybody came by to write that down. */
function hasStatus(status: AdminProposalStatus, now: Date): Prisma.Sql {
  const stored = Prisma.sql`p.status = ${status}::"AdminProposalStatus"`;
  switch (status) {
    case OPEN:
      return Prisma.sql`(${stored} AND p.expires_at > ${now})`;
    case EXPIRED:
      return Prisma.sql`(${stored} OR (p.status = 'OPEN' AND p.expires_at <= ${now}))`;
    default:
      return stored;
  }
}

function shown(row: Known<Row>, actor: AdminActor, now: Date) {
  const status =
    row.status === OPEN && row.expiresAt <= now ? EXPIRED : row.status;
  return {
    id: row.id,
    kind: row.kind,
    status,
    summary: row.summary,
    reason: row.reason,
    resource: row.resource,
    resourceId: row.resourceId,
    customer: holds(actor.permissions, 'customers:view') ? row.customer : null,
    changes: row.changes as unknown as AuditChange[],
    proposedBy: row.proposedBy,
    proposedAt: row.proposedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decisionNote: row.decisionNote,
    canDecide:
      status === OPEN &&
      !isSamePerson(row, actor) &&
      holds(actor.permissions, PROPOSAL_KINDS[row.kind].decide),
  };
}
