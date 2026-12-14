import { NotFoundException } from '@nestjs/common';
import { type ComplianceCase, Prisma } from '@prisma/client';
import { holds, type Permission } from '../access/permissions';

/**
 * The one place that says who may know that a compliance case exists (docs-admin-design.md, section 8).
 *
 * A case that is, or ever was, about suspicious activity (`restricted`) is nothing to anybody without compliance:reports: not
 * in a list, a count or a search, not by its id, not through a link, a proposal or a line of the audit log. Telling somebody
 * that such a case exists can be an offence, so whoever lacks the permission gets the very answer an id that never existed
 * gets. Every query that can reach a case, its proposals or its audit entries takes its condition from here.
 */

export const REPORTS: Permission = 'compliance:reports';
const CASES: Permission = 'compliance:view';
/** `resource` in the audit log, and of a proposal. */
export const CASE_AUDIT = 'compliance_case';
/** Of a link between two cases. Its own, with the link's id: it must be hidden when either case is, whenever that happens. */
export const CASE_LINK_AUDIT = 'compliance_case_link';
export const CASE_PROPOSAL = 'COMPLIANCE_CASE';

export const maySeeRestricted = (permissions: readonly string[]): boolean =>
  holds(permissions, REPORTS);

export const caseNotFound = () => new NotFoundException('Case not found');

/** For `compliance_cases c`. */
export const visibleCases = (permissions: readonly string[]): Prisma.Sql =>
  maySeeRestricted(permissions)
    ? Prisma.sql`TRUE`
    : Prisma.sql`NOT c.restricted`;

/** The same for Prisma's own queries. */
export const visibleCasesWhere = (
  permissions: readonly string[],
): Prisma.ComplianceCaseWhereInput =>
  maySeeRestricted(permissions) ? {} : { restricted: false };

/** The case, or the same 404 whether it is hidden or was never there. */
export function ifVisible(
  found: ComplianceCase | null,
  permissions: readonly string[],
): ComplianceCase {
  if (!found || (found.restricted && !maySeeRestricted(permissions))) {
    throw caseNotFound();
  }
  return found;
}

const isRestricted = (id: Prisma.Sql) =>
  Prisma.sql`EXISTS (SELECT 1 FROM compliance_cases hidden WHERE hidden.id = ${id}::uuid AND hidden.restricted)`;

/**
 * For `admin_proposals p`. CASE, because it alone promises that a resource id is read as a UUID only where it is one. One
 * primary key lookup for each proposal about a case, none for the others.
 */
export const visibleProposals = (permissions: readonly string[]): Prisma.Sql =>
  maySeeRestricted(permissions)
    ? Prisma.sql`TRUE`
    : Prisma.sql`NOT CASE WHEN p.resource = ${CASE_PROPOSAL} THEN ${isRestricted(Prisma.sql`p.resource_id`)} ELSE FALSE END`;

/** `action` of the audit entry that a ticket was referred to compliance. */
export const REFERRED = 'support_ticket.referred';

/**
 * Whether somebody is told that a ticket was referred to compliance. Not who sees cases but not the restricted ones: a referral
 * whose case is not in their list would tell them that it became one. Always, whatever the case is now: a rule that depended
 * on it would say what it hides. Who sees no case at all has nothing to compare it with.
 */
export const maySeeReferrals = (permissions: readonly string[]): boolean =>
  maySeeRestricted(permissions) || !holds(permissions, CASES);

/** For `admin_audit_logs l`: what is written about a case, and about a proposal to close one, whenever it was written. */
export const visibleAudit = (permissions: readonly string[]): Prisma.Sql =>
  maySeeRestricted(permissions)
    ? Prisma.sql`TRUE`
    : Prisma.sql`${maySeeReferrals(permissions) ? Prisma.sql`TRUE` : Prisma.sql`l.action <> ${REFERRED}`}
      AND NOT CASE l.resource
        WHEN ${CASE_AUDIT} THEN ${isRestricted(Prisma.sql`l.resource_id`)}
        WHEN ${CASE_LINK_AUDIT} THEN EXISTS (SELECT 1 FROM compliance_case_links k
          JOIN compliance_cases hidden ON hidden.id IN (k.case_id, k.record_id)
          WHERE k.id = l.resource_id::uuid AND hidden.restricted)
        WHEN 'proposal' THEN EXISTS (SELECT 1 FROM admin_proposals p
          WHERE p.id = l.resource_id::uuid AND NOT (${visibleProposals(permissions)}))
        ELSE FALSE END`;
