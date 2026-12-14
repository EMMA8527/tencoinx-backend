import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  HeldVerifications,
  unapprovableReasons,
} from '../../../services/dojah/held-verifications.service';
import type { SignedInContext } from '../access/admin-access';
import { holds } from '../access/permissions';
import { AdminAudit } from '../audit/admin-audit.service';
import { LIMITS } from '../auth/admin-auth.constants';
import { AdminLimits } from '../auth/admin-limits.service';
import { customerSearch } from '../customers/customer-search';
import { AdminProposals } from '../proposals/admin-proposals.service';
import { conflict } from '../shared/admin-errors';
import { holdActor } from '../shared/admin-locks';
import {
  afterCursor,
  afterCursorOldestFirst,
  type Cursor,
  cursorTime,
  decodeCursor,
  pageOf,
} from '../shared/cursor';
import { allOf, readPeriod, within } from '../shared/list.dto';
import type { AdminKycQueryDto } from './admin-kyc.dto';
import {
  type Check,
  CHECK_PROVIDERS,
  CHECK_SELECT,
  KYC_STATUS_SQL,
  type KycCheckStatus,
  kycCheckStatus,
  readChecks,
} from './identity-checks';
import { KYC_RESOURCE } from './kyc-proposal';

const TIME = Prisma.sql`h.created_at`;
const ID = Prisma.sql`h.id`;
/** The newest result Dojah gave a customer: one row for each customer who ever tried. Index (user_id, created_at). */
const NEWEST = Prisma.sql`h.provider = 'DOJAH' AND NOT EXISTS (
  SELECT 1 FROM kyc_histories newer WHERE newer.user_id = h.user_id AND newer.provider = 'DOJAH'
    AND (newer.created_at, newer.id) > (h.created_at, h.id))`;
/** These wait for somebody: the longest wait is at the top. The others are read newest first. */
const WAITING: readonly (KycCheckStatus | undefined)[] = [
  'REVIEW',
  'PROCESSING',
];
const MAX_HISTORY = 50;
const NOT_UNDER_REVIEW = 'This identity check is not under review any more.';
const NO_NAME = "Dojah's record of this check has no name.";

const PERSON = {
  id: true,
  fullName: true,
  username: true,
  deletedAt: true,
  profile: {
    select: {
      countryCode: true,
      identityVerified: true,
      isUnderReview: true,
      idVerificationIsProcessing: true,
      kycStatus: true,
    },
  },
} satisfies Prisma.UserSelect;
type Person = Prisma.UserGetPayload<{ select: typeof PERSON }>;

/** Identity checks: what they say in our codes, and the two decisions about one that is held. */
@Injectable()
export class AdminKycService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly held: HeldVerifications,
    private readonly proposals: AdminProposals,
    private readonly audit: AdminAudit,
    private readonly limits: AdminLimits,
  ) {}

  /** One row for each customer who has tried, by the time of Dojah's last result. Closed accounts are left out. */
  async list(query: AdminKycQueryDto) {
    const { limit, status } = query;
    const cursor = decodeCursor(query.cursor);
    const oldestFirst = WAITING.includes(status);
    const where = allOf([
      NEWEST,
      Prisma.sql`u.deleted_at IS NULL`,
      oldestFirst
        ? afterCursorOldestFirst(cursor, TIME, ID)
        : afterCursor(cursor, TIME, ID),
      ...within(TIME, readPeriod(query)),
      ...(status ? [KYC_STATUS_SQL[status]] : []),
      ...(query.country ? [Prisma.sql`p.country_code = ${query.country}`] : []),
      ...(query.search === undefined ? [] : [customerSearch(query.search)]),
    ]);
    const direction = oldestFirst ? Prisma.sql`ASC` : Prisma.sql`DESC`;
    const found = await this.prisma.$queryRaw<(Cursor & { userId: string })[]>`
      SELECT h.id, h.user_id AS "userId", ${cursorTime(TIME)} AS at
      FROM kyc_histories h
      JOIN user_profiles p ON p.user_id = h.user_id
      JOIN users u ON u.id = h.user_id
      WHERE ${where}
      ORDER BY h.created_at ${direction}, h.id ${direction} LIMIT ${limit + 1}`;
    const { rows, nextCursor } = pageOf(found, limit);
    const ids = rows.map(({ userId }) => userId);
    const [people, checks, open] = await Promise.all([
      this.prisma.user.findMany({
        where: { id: { in: ids } },
        select: PERSON,
      }),
      this.newestChecks(ids),
      this.proposals.openFor(ids),
    ]);
    const byId = new Map(people.map((person) => [person.id, person]));
    return {
      data: ids.flatMap((id) => {
        const person = byId.get(id);
        return person
          ? [kycRow(person, checks.get(id) ?? [], open.get(id)?.id ?? null)]
          : [];
      }),
      nextCursor,
    };
  }

  /** Weeks start on Monday in Lagos. Counts customers, not attempts. */
  async summary() {
    const [counts] = await this.prisma.$queryRaw<
      {
        review: number;
        processing: number;
        failedThisWeek: number;
        verifiedThisWeek: number;
      }[]
    >`
      WITH week AS (SELECT date_trunc('week', now(), 'Africa/Lagos') AS start)
      SELECT
        (SELECT count(*)::int FROM user_profiles p JOIN users u ON u.id = p.user_id
          WHERE ${KYC_STATUS_SQL.REVIEW} AND u.deleted_at IS NULL) AS review,
        (SELECT count(*)::int FROM user_profiles p JOIN users u ON u.id = p.user_id
          WHERE ${KYC_STATUS_SQL.PROCESSING} AND u.deleted_at IS NULL) AS processing,
        (SELECT count(DISTINCT h.user_id)::int FROM kyc_histories h, week
          WHERE h.created_at >= week.start AND h.status = 'FAILED') AS "failedThisWeek",
        (SELECT count(*)::int FROM user_profiles p, week
          WHERE p.identity_verified AND p.identity_verified_at >= week.start) AS "verifiedThisWeek"`;
    return counts;
  }

  /** Asks Dojah nothing: what could be approved is judged on the stored reasons, and again on Dojah's own when proposed. */
  async get({ actor }: SignedInContext, customerId: string) {
    const person = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: PERSON,
    });
    if (!person) throw new NotFoundException('Customer not found');
    const [rows, open] = await Promise.all([
      this.prisma.kycHistory.findMany({
        where: { userId: customerId, provider: { in: CHECK_PROVIDERS } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: MAX_HISTORY,
        select: CHECK_SELECT,
      }),
      this.proposals.openFor([customerId]),
    ]);
    const checks = readChecks(rows);
    const row = kycRow(person, checks, open.get(customerId)?.id ?? null);
    const whyNot = whyNotApprove(
      person,
      row,
      holds(actor.permissions, 'kyc:manage'),
    );
    return {
      ...row,
      history: checks.map(({ at, outcome, reasons, reference }) => ({
        at,
        outcome,
        reasons,
        reference,
      })),
      nameMatches: nameMatches(row.status, row.reasons),
      canApprove: whyNot === null,
      whyNot,
    };
  }

  /**
   * D-040: the name on the ID beside the one the customer signed up with, for who decides a name that did not match. Dojah's
   * record as it is now; kept nowhere. The audit entry says who looked at whose and never the name, and is committed before the
   * name leaves this method: no entry, no name.
   */
  async nameOnId(context: SignedInContext, customerId: string) {
    await this.limits.claim(LIMITS.namesOnIds, context.actor.id);
    const person = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: { ...PERSON, firstName: true, otherName: true, lastName: true },
    });
    if (!person) throw new NotFoundException('Customer not found');
    // Nobody's record is fetched who is not under review. Asked again below, under the lock.
    if (
      person.deletedAt !== null ||
      !person.profile ||
      kycCheckStatus(person.profile) !== 'REVIEW'
    ) {
      throw conflict(NOT_UNDER_REVIEW, 'CHECK_NOT_IN_REVIEW');
    }
    const record = await this.held.fetch(customerId);
    if (!record) throw conflict(NO_NAME, 'NO_NAME_ON_RECORD');
    const onId = await this.prisma.$transaction(async (tx) => {
      await holdActor(tx, context.actor, 'kyc:manage');
      const held = await this.held.nameOnId(tx, customerId, record);
      if (!held) throw conflict(NOT_UNDER_REVIEW, 'CHECK_NOT_IN_REVIEW');
      if (!held.name) throw conflict(NO_NAME, 'NO_NAME_ON_RECORD');
      await this.audit.record(tx, context, {
        action: 'kyc.name_viewed',
        resource: 'customer',
        resourceId: customerId,
        description: "Looked at the name on a customer's ID",
      });
      return held.name;
    });
    return {
      nameOnId: { first: onId.first, middle: onId.middle, last: onId.last },
      signedUpName: {
        first: person.firstName,
        middle: person.otherName,
        last: person.lastName,
      },
    };
  }

  /** One person is enough: nothing opens, and the customer may try again. They read our fixed words, never `reason`. */
  async refuse(context: SignedInContext, customerId: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      await holdActor(tx, context.actor, 'kyc:manage');
      await this.proposals.endOpenFor(tx, context, KYC_RESOURCE, customerId);
      if (!(await this.held.refuse(tx, customerId))) {
        throw conflict(NOT_UNDER_REVIEW);
      }
      await this.audit.record(tx, context, {
        action: 'kyc.refused',
        resource: 'customer',
        resourceId: customerId,
        description: 'Refused an identity check held for review',
        reason,
        changes: [{ field: 'status', before: 'REVIEW', after: 'FAILED' }],
      });
    });
    return this.get(context, customerId);
  }

  async proposeApproval(
    context: SignedInContext,
    customerId: string,
    reason: string,
  ) {
    const person = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: PERSON,
    });
    if (!person) throw new NotFoundException('Customer not found');
    return this.proposals.propose(
      context,
      'APPROVE_KYC',
      { customerId },
      reason,
    );
  }

  /** The newest rows of each customer and kind of decision: enough to say how their last check ended. */
  private async newestChecks(
    userIds: readonly string[],
  ): Promise<ReadonlyMap<string, Check[]>> {
    const rows = await this.prisma.kycHistory.findMany({
      where: {
        userId: { in: [...userIds] },
        provider: { in: CHECK_PROVIDERS },
      },
      distinct: ['userId', 'provider'],
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: CHECK_SELECT,
    });
    const byUser = new Map<string, typeof rows>();
    for (const row of rows) {
      const own = byUser.get(row.userId);
      if (own) own.push(row);
      else byUser.set(row.userId, [row]);
    }
    return new Map(
      [...byUser].map(([userId, own]) => [userId, readChecks(own)]),
    );
  }
}

/** `checks`: the customer's, newest first. */
function kycRow(
  person: Person,
  checks: readonly Check[],
  openProposalId: string | null,
) {
  const status = person.profile && kycCheckStatus(person.profile);
  const [last] = checks;
  const waiting = status === 'REVIEW' || status === 'PROCESSING';
  return {
    customer: {
      id: person.id,
      fullName: person.fullName,
      username: person.username,
    },
    status,
    idType: last?.idType ?? null,
    country: person.profile?.countryCode ?? null,
    reasons: status === null ? [] : (last?.reasons ?? []),
    submittedAt: checks.find(({ byStaff }) => !byStaff)?.at ?? null,
    waitingSince: waiting ? (last?.at ?? null) : null,
    openProposalId,
  };
}

/** Whether the name on the ID is the one the customer typed, as far as the last result tells; null when it does not. */
function nameMatches(
  status: KycCheckStatus | null,
  reasons: readonly string[],
): boolean | null {
  if (reasons.includes('name_mismatch')) return false;
  if (status === 'VERIFIED') return true;
  return status === 'REVIEW' &&
    reasons.length > 0 &&
    !reasons.includes('record_name_missing') &&
    !reasons.includes('profile_name_too_short')
    ? true
    : null;
}

function whyNotApprove(
  person: Person,
  row: ReturnType<typeof kycRow>,
  mayPropose: boolean,
): string | null {
  if (person.deletedAt !== null) return 'This account was closed.';
  if (row.status !== 'REVIEW') return 'This check is not under review.';
  if (row.reasons.includes('identity_in_use')) {
    return 'Another account has this ID. One ID can open one account, so this can never be approved.';
  }
  if (row.reasons.length === 0) return 'We do not know why this was held.';
  if (unapprovableReasons(row.reasons).length > 0) {
    return 'A check was missing or was clearly failed. The customer has to verify again.';
  }
  if (row.openProposalId) return 'Its approval is already proposed.';
  return mayPropose ? null : 'Your role does not allow this.';
}
