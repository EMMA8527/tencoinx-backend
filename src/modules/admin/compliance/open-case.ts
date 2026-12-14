import {
  type ComplianceCaseSeverity,
  type ComplianceCaseSource,
  ComplianceCaseType,
  type ComplianceLinkKind,
  type Prisma,
  type TransactionKind,
} from '@prisma/client';
import { maskCardNumbers } from '../../../utils/card-number.util';
import { newPublicNumber } from '../../../utils/public-number.util';
import type { SignedInContext } from '../access/admin-access';
import type { AdminAudit } from '../audit/admin-audit.service';
import { CASE_AUDIT } from './case-visibility';

const { SUSPICIOUS_ACTIVITY, SANCTIONS } = ComplianceCaseType;

/**
 * What a type asks of a case for good: neither ever goes back, whatever the type becomes (a trigger says so too). Added to what
 * the case has already.
 */
export const marksOf = (type: ComplianceCaseType) => ({
  ...(type === SUSPICIOUS_ACTIVITY ? { restricted: true } : {}),
  ...(type === SUSPICIOUS_ACTIVITY || type === SANCTIONS
    ? { twoPersonClose: true }
    : {}),
});

/** Only `resolveLink` (case-links.ts), or a record the caller has just read, makes one. */
export type CaseLinkTarget = {
  readonly kind: ComplianceLinkKind;
  readonly id: string;
  readonly transactionKind: TransactionKind | null;
};

/**
 * Writes a case, its links and the one audit entry. Nothing is written on the customer, the transaction or the ticket, whose
 * pages must not show that a case exists. The title is not in the audit log: it may say what the case is about.
 */
export async function openCase(
  tx: Prisma.TransactionClient,
  audit: AdminAudit,
  context: SignedInContext,
  {
    links,
    title,
    details,
    type,
    ...rest
  }: {
    type: ComplianceCaseType;
    severity: ComplianceCaseSeverity;
    source: ComplianceCaseSource;
    title: string;
    details: string;
    customerId: string | null;
    dueAt: Date | null;
    links: readonly CaseLinkTarget[];
    requestKey: string;
  },
): Promise<{ id: string }> {
  const created = await tx.complianceCase.create({
    data: {
      ...rest,
      ...marksOf(type),
      type,
      number: newPublicNumber('CASE'),
      title: maskCardNumbers(title),
      details: maskCardNumbers(details),
      createdById: context.actor.id,
    },
    select: { id: true, number: true },
  });
  await tx.complianceCaseLink.createMany({
    data: links.map(({ kind, id, transactionKind }) => ({
      caseId: created.id,
      kind,
      recordId: id,
      transactionKind,
      addedById: context.actor.id,
    })),
    skipDuplicates: true,
  });
  await audit.record(tx, context, {
    action: 'compliance_case.opened',
    resource: CASE_AUDIT,
    resourceId: created.id,
    description: `Opened ${created.number}`,
    changes: [
      { field: 'type', before: null, after: type },
      { field: 'severity', before: null, after: rest.severity },
    ],
  });
  return { id: created.id };
}
