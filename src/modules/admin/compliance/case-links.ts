import { Injectable, NotFoundException } from '@nestjs/common';
import { ComplianceLinkKind, type Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { findTransactionRef } from '../../../utils/transaction-ref.util';
import type { CaseLinkDto } from './admin-compliance.dto';
import { visibleCasesWhere } from './case-visibility';
import type { CaseLinkTarget } from './open-case';

const { TRANSACTION, IDENTITY_CHECK, TICKET, CASE } = ComplianceLinkKind;
const MAX_SHOWN = 200;

export type CaseLinkView = {
  kind: ComplianceLinkKind;
  id: string;
  transactionKind: string | null;
  label: string;
  addedAt: string;
};

/**
 * The record a link asks for, once it is known to be there. A case this admin may not know of is not there: the answer is the
 * one for any unknown id.
 */
export async function resolveLink(
  tx: Prisma.TransactionClient,
  permissions: readonly string[],
  { kind, id, transactionKind = null }: CaseLinkDto,
): Promise<CaseLinkTarget> {
  const exists = async (): Promise<boolean> => {
    const where = { id };
    const select = { id: true } as const;
    switch (kind) {
      case 'TRANSACTION':
        return (
          transactionKind !== null &&
          (await findTransactionRef(tx, { kind: transactionKind, id })) !== null
        );
      case 'IDENTITY_CHECK':
        return (await tx.user.findUnique({ where, select })) !== null;
      case 'TICKET':
        return (await tx.supportTicket.findUnique({ where, select })) !== null;
      case 'CASE':
        return (
          (await tx.complianceCase.findFirst({
            where: { id, ...visibleCasesWhere(permissions) },
            select,
          })) !== null
        );
    }
  };
  if (!(await exists())) {
    throw new NotFoundException('Nothing to link was found with this id');
  }
  return { kind, id, transactionKind };
}

@Injectable()
export class CaseLinks {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * What a case is linked to, and the cases linked to it: a link between two cases shows on both. One this admin may not know
   * of is left out, on either side. One query for each kind.
   */
  async of(
    permissions: readonly string[],
    caseId: string,
  ): Promise<CaseLinkView[]> {
    const links = await this.prisma.complianceCaseLink.findMany({
      where: { OR: [{ caseId }, { kind: CASE, recordId: caseId }] },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: MAX_SHOWN,
    });
    const targets = links.map((link) => ({
      ...link,
      targetId: link.caseId === caseId ? link.recordId : link.caseId,
    }));
    const ids = (kind: ComplianceLinkKind) => ({
      in: targets.filter((one) => one.kind === kind).map((one) => one.targetId),
    });
    const [cases, tickets, customers, references] = await Promise.all([
      this.prisma.complianceCase.findMany({
        where: { id: ids(CASE), ...visibleCasesWhere(permissions) },
        select: { id: true, number: true },
      }),
      this.prisma.supportTicket.findMany({
        where: { id: ids(TICKET) },
        select: { id: true, number: true },
      }),
      this.prisma.user.findMany({
        where: { id: ids(IDENTITY_CHECK) },
        select: { id: true, fullName: true },
      }),
      this.references(ids(TRANSACTION)),
    ]);
    const labels: Record<ComplianceLinkKind, ReadonlyMap<string, string>> = {
      CASE: new Map(cases.map((one) => [one.id, one.number])),
      TICKET: new Map(tickets.map((one) => [one.id, one.number])),
      IDENTITY_CHECK: new Map(customers.map((one) => [one.id, one.fullName])),
      TRANSACTION: references,
    };
    const shown = new Map<string, CaseLinkView>();
    for (const { kind, targetId, transactionKind, createdAt } of targets) {
      const label = labels[kind].get(targetId);
      const key = `${kind}:${targetId}`;
      // Without a label it is not for this admin. Two cases that link to each other are one link.
      if (label === undefined || shown.has(key)) continue;
      shown.set(key, {
        kind,
        id: targetId,
        transactionKind,
        label,
        addedAt: createdAt.toISOString(),
      });
    }
    return [...shown.values()];
  }

  private async references(id: {
    in: string[];
  }): Promise<ReadonlyMap<string, string>> {
    if (id.in.length === 0) return new Map();
    const query = {
      where: { id },
      select: { id: true, reference: true },
    } as const;
    const rows = await Promise.all([
      this.prisma.fiatTransaction.findMany(query),
      this.prisma.cryptoTransaction.findMany(query),
      this.prisma.cryptoTradeTransaction.findMany(query),
    ]);
    return new Map(rows.flat().map((row) => [row.id, row.reference]));
  }
}
