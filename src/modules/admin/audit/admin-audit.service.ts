import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AdminClient } from '../../../common/admin/admin-client';
import { PrismaService } from '../../../prisma/prisma.service';
import { maskPersonalText } from '../../../utils/text.util';

export type AuditResult = 'success' | 'failure' | 'denied';
export type AuditValue = string | number | boolean | null | readonly string[];
export type AuditChange = {
  readonly field: string;
  readonly before: AuditValue;
  readonly after: AuditValue;
};
export type AuditEntry = {
  /** "<resource>.<what happened>" */
  readonly action: string;
  readonly resource: string;
  readonly resourceId?: string | null;
  readonly description: string;
  readonly result?: AuditResult;
  /** Only the fields that changed. Values as an auditor may read them: names and states, never personal data. */
  readonly changes?: readonly AuditChange[];
  /** What an admin typed to explain it. Masked: people paste numbers and emails into such boxes. */
  readonly reason?: string;
};
/** `actor` null: before a session, or the create-admin script. */
export type AuditContext = {
  readonly actor: {
    readonly id: string;
    readonly name: string;
    readonly email: string;
  } | null;
  readonly client: AdminClient;
};

/** A change to one of these is logged as having happened ("authenticator reset"), never with its values. */
const NEVER_LOGGED =
  /password|secret|token|code|hash|\bpin\b|bvn|nin_|identity_?number|phone|email/i;

function rowFor(
  { actor, client }: AuditContext,
  entry: AuditEntry,
): Prisma.AdminAuditLogUncheckedCreateInput {
  const unsafe = entry.changes?.find(({ field }) => NEVER_LOGGED.test(field));
  if (unsafe) {
    throw new Error(`the audit log must not hold values of "${unsafe.field}"`);
  }
  const reason = entry.reason && maskPersonalText(entry.reason);
  return {
    adminId: actor?.id ?? null,
    // As they were then: a later change of name must not rewrite history.
    adminName: actor?.name ?? null,
    adminEmail: actor?.email ?? null,
    action: entry.action,
    resource: entry.resource,
    resourceId: entry.resourceId ?? null,
    description: reason
      ? `${entry.description}. Reason: ${reason}`
      : entry.description,
    result: entry.result ?? 'success',
    metadata: {
      ...(entry.changes?.length
        ? { changes: entry.changes.map((change) => ({ ...change })) }
        : {}),
      ...(client.requestId ? { requestId: client.requestId } : {}),
    },
    ipAddress: client.ipAddress,
    userAgent: client.userAgent,
  };
}

/**
 * The one writer of admin_audit_logs (docs-admin-design.md, section 2, rule 9). The database refuses to change or delete a
 * row (migration 20261217090000).
 */
@Injectable()
export class AdminAudit {
  private readonly logger = new Logger(AdminAudit.name);

  constructor(private readonly prisma: PrismaService) {}

  /** In the transaction of what it describes: both happen or neither does. */
  async record(
    tx: Prisma.TransactionClient,
    context: AuditContext,
    entry: AuditEntry,
  ): Promise<void> {
    await tx.adminAuditLog.create({ data: rowFor(context, entry) });
  }

  /**
   * For what was refused: there is no change to share a transaction with. A refusal stands even when it cannot be logged,
   * so a failure here is only reported to the application log.
   */
  async recordRefusal(context: AuditContext, entry: AuditEntry): Promise<void> {
    try {
      await this.prisma.adminAuditLog.create({ data: rowFor(context, entry) });
    } catch (error) {
      this.logger.error(
        `The audit log did not take a refusal (${entry.action}): ${error instanceof Error ? error.name : 'unknown error'}`,
      );
    }
  }
}
