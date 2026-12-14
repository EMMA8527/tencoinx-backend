import type { Prisma } from '@prisma/client';
import type { AuditChange, AuditEntry } from '../audit/admin-audit.service';
import type { Permission } from '../access/permissions';

/**
 * D-034, docs-admin-design.md section 6: everything two admins do together. A closed list: a kind is added here, with its
 * handler in proposal-handlers.service.ts (the compiler asks for it). A stored kind that is not here any more is neither
 * shown nor run.
 */
export const PROPOSAL_KINDS = {
  CREDIT_DEPOSIT: {
    view: 'reviews:view',
    propose: 'reviews:manage',
    decide: 'approvals:decide',
  },
  RETURN_WITHDRAWAL: {
    view: 'reviews:view',
    propose: 'reviews:manage',
    decide: 'approvals:decide',
  },
  RECOVER_PAYMENT: {
    view: 'reviews:view',
    propose: 'reviews:manage',
    decide: 'approvals:decide',
  },
  CLOSE: {
    view: 'reviews:view',
    propose: 'reviews:manage',
    decide: 'approvals:decide',
  },
  APPROVE_KYC: {
    view: 'kyc:view',
    propose: 'kyc:manage',
    decide: 'kyc:manage',
  },
  /** Also compliance:reports, for a case about suspicious activity (compliance/case-visibility.ts). */
  CLOSE_CASE: {
    view: 'compliance:view',
    propose: 'compliance:manage',
    decide: 'compliance:manage',
  },
} as const satisfies Record<
  string,
  Record<'view' | 'propose' | 'decide', Permission>
>;

export type ProposalKind = keyof typeof PROPOSAL_KINDS;
export const PROPOSAL_KIND_KEYS = Object.keys(PROPOSAL_KINDS) as [
  ProposalKind,
  ...ProposalKind[],
];
export const isProposalKind = (text: string): text is ProposalKind =>
  Object.hasOwn(PROPOSAL_KINDS, text);

function openedBy(
  ...uses: ('view' | 'propose' | 'decide')[]
): readonly [Permission, ...Permission[]] {
  const [first, ...others] = new Set(
    uses.flatMap((use) =>
      PROPOSAL_KIND_KEYS.map((kind): Permission => PROPOSAL_KINDS[kind][use]),
    ),
  );
  return [first, ...others];
}
/** What opens the routes over every kind. The service then asks for the permission of the kind itself. */
export const MAY_SEE_SOME = openedBy('view', 'decide');
export const MAY_DECIDE_SOME = openedBy('decide');
export const MAY_PROPOSE_SOME = openedBy('propose');

/** What a person is shown, and what must still be so when somebody approves. Ids, codes and amounts; no personal data. */
export type Inspection = {
  /** One sentence: what will happen. */
  readonly summary: string;
  readonly changes: readonly AuditChange[];
  /** Compared whole. If anything in it differs at approval, nothing runs. */
  readonly snapshot: Prisma.JsonObject;
};

export type Decision = {
  readonly proposalId: string;
  /** The admin who approved. */
  readonly approverId: string;
  readonly reason: string;
};

export type Executed = {
  /** What it did to the record, for that record's own history in the audit log. */
  readonly audit: AuditEntry;
  /** Runs once the transaction has committed: what the customer is told. Must not throw. */
  readonly afterCommit?: () => Promise<void>;
};

/**
 * One action, ready to be looked at and run. Made anew from the stored input for every step, with what the provider
 * answered a moment ago.
 */
export interface PreparedAction {
  readonly resource: string;
  readonly resourceId: string;
  /** Exactly what is stored, and what `prepare` will be given at approval. */
  readonly input: Prisma.JsonObject;
  /** Whom it is about, for the list. Null: nobody is known. */
  readonly customerId: string | null;
  /**
   * In the transaction: locks the record, reads it again and puts it beside the provider's answer. Writes nothing. Throws
   * `conflict` when the action is not possible: at approval that means something changed.
   */
  inspect(tx: Prisma.TransactionClient): Promise<Inspection>;
  /**
   * In the same transaction, after `inspect` gave what the proposer saw. Runs the existing path; whatever it throws rolls
   * the approval back with it.
   */
  run(tx: Prisma.TransactionClient, decision: Decision): Promise<Executed>;
}

export interface ProposalHandler {
  /**
   * Outside any transaction: reads the input, and asks the provider when the kind depends on one. Throws `conflict` when the
   * provider's answer rules the action out, and a 503 when there is no clear answer: then nothing is known to have
   * changed, and the proposal stays open.
   */
  prepare(input: Prisma.JsonObject): Promise<PreparedAction>;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** An id in a stored input. Inputs are written by us: anything else is a bug, or a row somebody edited. */
export function idIn(input: Prisma.JsonObject, field: string): string {
  const value = input[field];
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error(`the proposal's input has no usable ${field}`);
  }
  return value.toLowerCase();
}

/** JSON with its keys in order, so that a value read back from jsonb, which reorders them, compares equal. O(n log n). */
export function canonicalJson(value: Prisma.JsonValue | undefined): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
