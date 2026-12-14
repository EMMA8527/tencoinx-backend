import { Injectable } from '@nestjs/common';
import {
  type ComplianceCase,
  ComplianceCaseOutcome,
  ComplianceCaseStatus,
  type Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { AuditEntry } from '../audit/admin-audit.service';
import {
  type Decision,
  type Executed,
  idIn,
  type Inspection,
  type PreparedAction,
  type ProposalHandler,
} from '../proposals/proposal-kinds';
import { conflict } from '../shared/admin-errors';
import { inWords } from '../shared/words';
import { CASE_AUDIT, CASE_PROPOSAL } from './case-visibility';

export const caseClosed = () => conflict('This case is closed.');

/** The case, locked until the transaction ends, and as it is then. After the case's proposal lock, where that is taken. */
export async function lockCase(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<ComplianceCase | null> {
  await tx.$queryRaw`SELECT id FROM compliance_cases WHERE id = ${id}::uuid FOR UPDATE`;
  return tx.complianceCase.findUnique({ where: { id } });
}

/** Closes a case whose lock is held and that is not closed. For good: the database lets nothing change it after this. */
export async function closeCase(
  tx: Prisma.TransactionClient,
  found: ComplianceCase,
  {
    outcome,
    reason,
    adminId,
  }: { outcome: ComplianceCaseOutcome; reason: string; adminId: string },
): Promise<AuditEntry> {
  await tx.complianceCase.update({
    where: { id: found.id, status: { not: ComplianceCaseStatus.CLOSED } },
    data: {
      status: ComplianceCaseStatus.CLOSED,
      outcome,
      closeReason: reason,
      closedById: adminId,
      closedAt: new Date(),
    },
  });
  return {
    action: 'compliance_case.closed',
    resource: CASE_AUDIT,
    resourceId: found.id,
    description: `Closed ${found.number} as ${inWords(outcome)}`,
    reason,
    changes: [{ field: 'status', before: found.status, after: 'CLOSED' }],
  };
}

/**
 * CLOSE_CASE: the closing of a case that ever was about suspicious activity or sanctions, by two people. Who may know of the
 * proposal is case-visibility.ts's to say; AdminProposals asks it for the proposer and the approver alike.
 */
@Injectable()
export class CloseCase implements ProposalHandler {
  constructor(private readonly prisma: PrismaService) {}

  async prepare(input: Prisma.JsonObject): Promise<PreparedAction> {
    const caseId = idIn(input, 'caseId');
    const outcome = outcomeIn(input);
    const found = await this.prisma.complianceCase.findUnique({
      where: { id: caseId },
      select: { customerId: true },
    });
    return {
      resource: CASE_PROPOSAL,
      resourceId: caseId,
      input: { caseId, outcome },
      customerId: found?.customerId ?? null,
      inspect: (tx) => this.inspect(tx, caseId, outcome),
      run: (tx, decision) => this.run(tx, caseId, outcome, decision),
    };
  }

  private async inspect(
    tx: Prisma.TransactionClient,
    caseId: string,
    outcome: ComplianceCaseOutcome,
  ): Promise<Inspection> {
    const found = await lockOpenCase(tx, caseId);
    return {
      summary: `Close ${found.number} as ${inWords(outcome)}`,
      changes: [
        { field: 'status', before: found.status, after: 'CLOSED' },
        { field: 'outcome', before: null, after: outcome },
      ],
      snapshot: {
        type: found.type,
        severity: found.severity,
        status: found.status,
        reportedAt: found.reportedAt?.toISOString() ?? null,
        reportReference: found.reportReference,
      },
    };
  }

  private async run(
    tx: Prisma.TransactionClient,
    caseId: string,
    outcome: ComplianceCaseOutcome,
    { approverId, reason }: Decision,
  ): Promise<Executed> {
    const found = await lockOpenCase(tx, caseId);
    return {
      audit: await closeCase(tx, found, {
        outcome,
        reason,
        adminId: approverId,
      }),
    };
  }
}

async function lockOpenCase(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<ComplianceCase> {
  const found = await lockCase(tx, id);
  if (!found || found.status === ComplianceCaseStatus.CLOSED) {
    throw caseClosed();
  }
  return found;
}

function outcomeIn({ outcome }: Prisma.JsonObject): ComplianceCaseOutcome {
  const known = Object.values(ComplianceCaseOutcome).find(
    (one) => one === outcome,
  );
  if (!known) throw new Error("the proposal's input has no usable outcome");
  return known;
}
