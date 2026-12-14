import { Injectable } from '@nestjs/common';
import { type AdminAuditLog, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  maySeeReferrals,
  REFERRED,
  visibleAudit,
} from '../compliance/case-visibility';
import {
  afterCursor,
  type Cursor,
  cursorTime,
  decodeCursor,
  inOrderOf,
  pageOf,
} from '../shared/cursor';
import { allOf, anywhere, readPeriod, within } from '../shared/list.dto';
import type { AdminAuditQueryDto } from './admin-audit.controller';

export type HistoryStep = { at: string; label: string; detail: string | null };
const MAX_HISTORY = 200;

const COLUMNS = {
  time: Prisma.sql`l.created_at`,
  id: Prisma.sql`l.id`,
};

/**
 * Reads the audit log. The admin is shown as they were named then. `search` looks in what happened, its action, and the
 * admin's name and email; without other filters it reads the log by date, newest first, until the page is full.
 */
@Injectable()
export class AdminAuditReader {
  constructor(private readonly prisma: PrismaService) {}

  /** `permissions`: the reader's. What is about a case they may not know of is left out, whatever they filter by. */
  async list(permissions: readonly string[], query: AdminAuditQueryDto) {
    const { limit } = query;
    const equal = (column: Prisma.Sql, value: string | undefined) =>
      value === undefined ? [] : [Prisma.sql`${column} = ${value}`];
    const text = query.search === undefined ? null : anywhere(query.search);
    const where = allOf([
      visibleAudit(permissions),
      afterCursor(decodeCursor(query.cursor), COLUMNS.time, COLUMNS.id),
      ...within(COLUMNS.time, readPeriod(query)),
      ...(query.adminId
        ? [Prisma.sql`l.admin_id = ${query.adminId}::uuid`]
        : []),
      ...equal(Prisma.sql`l.action`, query.action),
      ...equal(Prisma.sql`l.resource`, query.resource),
      ...equal(Prisma.sql`l.resource_id`, query.resourceId),
      ...equal(Prisma.sql`l.result`, query.result),
      ...(text
        ? [
            Prisma.sql`(l.description ILIKE ${text} OR l.action ILIKE ${text}
              OR l.admin_name ILIKE ${text} OR l.admin_email ILIKE ${text})`,
          ]
        : []),
    ]);
    const found = await this.prisma.$queryRaw<Cursor[]>`
      SELECT l.id, ${cursorTime(COLUMNS.time)} AS at
      FROM admin_audit_logs l WHERE ${where}
      ORDER BY l.created_at DESC, l.id DESC LIMIT ${limit + 1}`;
    const { rows, nextCursor } = pageOf(found, limit);
    const records = await this.prisma.adminAuditLog.findMany({
      where: { id: { in: rows.map(({ id }) => id) } },
    });
    return { data: inOrderOf(rows, records).map(auditRow), nextCursor };
  }

  /**
   * What staff did to one record, oldest first; the last 200 steps. The caller has checked that it may be read; what its reader
   * may not be told of a ticket is left out here.
   */
  async historyOf(
    permissions: readonly string[],
    resource: string,
    resourceId: string,
  ): Promise<HistoryStep[]> {
    const rows = await this.prisma.adminAuditLog.findMany({
      where: {
        resource,
        resourceId,
        result: 'success',
        ...(maySeeReferrals(permissions) ? {} : { action: { not: REFERRED } }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: MAX_HISTORY,
    });
    return rows.reverse().map(historyRow);
  }
}

/**
 * A record's own history as its page shows it: what happened, who did it and why. Ours, as AdminAudit wrote it: the reason
 * follows what was done.
 */
function historyRow(row: AdminAuditLog): HistoryStep {
  const [label, ...reason] = (row.description ?? '').split('. Reason: ');
  const by = row.adminName;
  return {
    at: row.createdAt.toISOString(),
    label,
    detail: [by, reason.join('. Reason: ')].filter(Boolean).join(': ') || null,
  };
}

function auditRow(row: AdminAuditLog) {
  return {
    id: row.id,
    admin:
      row.adminId === null
        ? null
        : {
            id: row.adminId,
            name: row.adminName ?? '',
            email: row.adminEmail ?? '',
          },
    action: row.action,
    resource: row.resource,
    resourceId: row.resourceId,
    description: row.description ?? '',
    result: row.result,
    changes: changesOf(row.metadata),
    ipAddress: row.ipAddress,
    createdAt: row.createdAt.toISOString(),
  };
}

/** As AdminAudit wrote them; null for a row without any. */
function changesOf(metadata: Prisma.JsonValue | null): Prisma.JsonArray | null {
  if (
    metadata === null ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata)
  ) {
    return null;
  }
  const { changes } = metadata;
  return Array.isArray(changes) ? changes : null;
}
