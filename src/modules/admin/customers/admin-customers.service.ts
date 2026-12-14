import { Injectable, NotFoundException } from '@nestjs/common';
import {
  type AccountStatus,
  type CryptoWalletAsset,
  Prisma,
  SessionScope,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  IDENTITY_NUMBER_SELECT,
  IdentityVault,
} from '../../../services/identity-vault/identity-vault.service';
import {
  decimalString,
  exactPlus,
  fiatString,
} from '../../../utils/decimal.util';
import { holdRemainingMs } from '../../../utils/hold.util';
import { formatUserName } from '../../../utils/user-name.util';
import {
  endDevicePush,
  lockAccountState,
  lockActiveSessions,
  lockProfileRow,
} from '../../../utils/row-locks.util';
import {
  NEW_DEVICE_WITHDRAW_LOCK_HOURS,
  PIN_RESET_WITHDRAW_LOCK_HOURS,
} from '../../pay/constants/pay.constants';
import type { SignedInContext } from '../access/admin-access';
import { AdminAudit } from '../audit/admin-audit.service';
import { conflict } from '../shared/admin-errors';
import { holdActor } from '../shared/admin-locks';
import {
  afterCursor,
  type Cursor,
  cursorTime,
  decodeCursor,
  inOrderOf,
  pageOf,
} from '../shared/cursor';
import {
  type AdminPageDto,
  allOf,
  readPeriod,
  within,
} from '../shared/list.dto';
import {
  maskAccount,
  maskEmail,
  maskFreeText,
  maskPhone,
} from '../shared/mask';
import type {
  AdminCustomersQueryDto,
  ChangeCustomerStatusDto,
} from './admin-customers.dto';
import {
  CHECK_PROVIDERS,
  CHECK_SELECT,
  readChecks,
} from '../kyc/identity-checks';
import { customerSearch } from './customer-search';

const CUSTOMER_TIME = Prisma.sql`u.created_at`;
const ACTIVITY_TIME = Prisma.sql`l.created_at`;
const OPEN_STATUSES = [TransactionStatus.PENDING, TransactionStatus.PROCESSING];
const MAX_SUBRECORDS = 100;
/** Enough to reach the last failure past the reports of a check still going on. */
const CHECKS_READ = 20;

const ROW_SELECT = {
  id: true,
  fullName: true,
  username: true,
  email: true,
  phone: true,
  accountStatus: true,
  deletedAt: true,
  createdAt: true,
  profile: {
    select: { countryCode: true, identityVerified: true, kycStatus: true },
  },
} satisfies Prisma.UserSelect;
type RowRecord = Prisma.UserGetPayload<{ select: typeof ROW_SELECT }>;

/**
 * One balance per token and network, which is how the admin shows them: a customer moved to another wallet company can
 * have coins on two wallets of one network. O(lines), in the order given.
 */
function perTokenAndChain(
  lines: readonly Pick<
    CryptoWalletAsset,
    'tokenSymbol' | 'chain' | 'balance'
  >[],
) {
  const totals = new Map<string, (typeof lines)[number]>();
  for (const line of lines) {
    const key = JSON.stringify([line.tokenSymbol, line.chain]);
    const { balance } = totals.get(key) ?? { balance: new Prisma.Decimal(0) };
    totals.set(key, { ...line, balance: exactPlus(balance, line.balance) });
  }
  return [...totals.values()].map((total) => ({
    token: total.tokenSymbol,
    network: total.chain,
    balance: decimalString(total.balance),
  }));
}

const iso = (time: Date | null | undefined) => time?.toISOString() ?? null;
const countryOf = (text: string | null | undefined) =>
  text && /^[A-Za-z]{2}$/.test(text) ? text.toUpperCase() : null;

/** Customers as an admin sees them: masked (shared/mask.ts), and the three things an admin can do to one. */
@Injectable()
export class AdminCustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly vault: IdentityVault,
    private readonly audit: AdminAudit,
  ) {}

  async list(query: AdminCustomersQueryDto) {
    const { limit } = query;
    const profile = [
      ...(query.kycStatus
        ? [Prisma.sql`p.kyc_status = ${query.kycStatus}::"KycStatus"`]
        : []),
      ...(query.country ? [Prisma.sql`p.country_code = ${query.country}`] : []),
    ];
    const where = allOf([
      afterCursor(decodeCursor(query.cursor), CUSTOMER_TIME, Prisma.sql`u.id`),
      ...within(CUSTOMER_TIME, readPeriod(query)),
      ...(query.status
        ? [Prisma.sql`u.account_status = ${query.status}::"AccountStatus"`]
        : []),
      ...(query.search === undefined ? [] : [customerSearch(query.search)]),
      ...(profile.length
        ? [
            Prisma.sql`EXISTS (SELECT 1 FROM user_profiles p WHERE p.user_id = u.id AND ${allOf(profile)})`,
          ]
        : []),
    ]);
    const found = await this.prisma.$queryRaw<Cursor[]>`
      SELECT u.id, ${cursorTime(CUSTOMER_TIME)} AS at FROM users u WHERE ${where}
      ORDER BY u.created_at DESC, u.id DESC LIMIT ${limit + 1}`;
    const { rows, nextCursor } = pageOf(found, limit);
    const ids = rows.map(({ id }) => id);
    const [customers, lastActive] = await Promise.all([
      this.prisma.user.findMany({
        where: { id: { in: ids } },
        select: ROW_SELECT,
      }),
      this.lastActive(ids),
    ]);
    return {
      data: inOrderOf(rows, customers).map((customer) =>
        customerRow(customer, lastActive.get(customer.id) ?? null),
      ),
      nextCursor,
    };
  }

  /** Deleted accounts are not counted. Days and weeks (from Monday) are UTC. One pass over the customers. */
  async summary() {
    const [counts] = await this.prisma.$queryRaw<
      {
        total: number;
        active: number;
        verified: number;
        newToday: number;
        newThisWeek: number;
        restricted: number;
      }[]
    >`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE u.account_status = 'ACTIVE')::int AS active,
        count(*) FILTER (WHERE p.identity_verified)::int AS verified,
        count(*) FILTER (WHERE u.created_at >= date_trunc('day', now(), 'UTC'))::int AS "newToday",
        count(*) FILTER (WHERE u.created_at >= date_trunc('week', now(), 'UTC'))::int AS "newThisWeek",
        count(*) FILTER (WHERE u.account_status <> 'ACTIVE')::int AS restricted
      FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE u.deleted_at IS NULL`;
    return counts;
  }

  async get(id: string) {
    const now = new Date();
    const customer = await this.prisma.user.findUnique({
      where: { id },
      select: {
        ...ROW_SELECT,
        uid: true,
        firstName: true,
        otherName: true,
        lastName: true,
        phoneVerified: true,
        pinRecoveredAt: true,
        profile: {
          select: {
            ...ROW_SELECT.profile.select,
            ...IDENTITY_NUMBER_SELECT,
            currencyCode: true,
            identityType: true,
            identityCountry: true,
            identityVerifiedAt: true,
          },
        },
        kycHistories: {
          where: { provider: { in: CHECK_PROVIDERS } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: CHECKS_READ,
          select: CHECK_SELECT,
        },
        payoutAccounts: {
          where: { status: 'ACTIVE' },
          orderBy: { createdAt: 'desc' },
          take: MAX_SUBRECORDS,
        },
        devices: { orderBy: { createdAt: 'desc' }, take: MAX_SUBRECORDS },
        cryptoWalletAssets: {
          orderBy: [{ tokenSymbol: 'asc' }, { chain: 'asc' }],
          select: { tokenSymbol: true, chain: true, balance: true },
        },
      },
    });
    if (!customer) throw new NotFoundException('Customer not found');
    const [balances, lastActive] = await Promise.all([
      this.balances(id, customer.profile?.currencyCode ?? null),
      this.lastActive([id]),
    ]);
    const { profile } = customer;
    // The hold a new device puts on its own withdrawals; the first device has none (WithdrawalHoldGuard).
    const newest = customer.devices.find((device) => !device.isFirstDevice);
    return {
      ...customerRow(customer, lastActive.get(id) ?? null),
      customerNumber: customer.uid,
      displayName: formatUserName(customer) || null,
      phoneVerified: customer.phoneVerified,
      balances,
      cryptoBalances: perTokenAndChain(customer.cryptoWalletAssets),
      payoutAccounts: customer.payoutAccounts.map((account) => ({
        id: account.id,
        bank: account.bankName,
        accountNumberMasked: maskAccount(account.accountNumber),
        name: account.accountName,
        createdAt: account.createdAt.toISOString(),
      })),
      devices: customer.devices.map((device) => ({
        id: device.id,
        label: device.deviceName ?? device.platform ?? 'Unknown device',
        firstSeenAt: device.createdAt.toISOString(),
        lastSeenAt: iso(device.lastSeenAt),
        isCurrent: device.isCurrent,
      })),
      identity:
        profile?.identityVerified && profile.identityType
          ? {
              idType: profile.identityType,
              idLast4: this.idLastFour(profile),
              country: countryOf(profile.identityCountry),
              verifiedAt: iso(profile.identityVerifiedAt),
            }
          : null,
      lastFailedCheck: profile?.identityVerified
        ? null
        : lastFailedCheck(customer.kycHistories),
      holds: {
        newDeviceUntil: holdEnds(
          newest?.createdAt ?? null,
          NEW_DEVICE_WITHDRAW_LOCK_HOURS,
          now,
        ),
        pinResetUntil: holdEnds(
          customer.pinRecoveredAt,
          PIN_RESET_WITHDRAW_LOCK_HOURS,
          now,
        ),
      },
    };
  }

  /** The one place an admin sees a whole email and phone. No log row, no answer: they are one transaction. */
  contact(context: SignedInContext, id: string) {
    return this.prisma.$transaction(async (tx) => {
      await holdActor(tx, context.actor, 'customers:view_private');
      const customer = await tx.user.findUnique({
        where: { id },
        select: { email: true, phone: true },
      });
      if (!customer) throw new NotFoundException('Customer not found');
      await this.audit.record(tx, context, {
        action: 'customer.contact_viewed',
        resource: 'customer',
        resourceId: id,
        description: "Looked at a customer's full email and phone",
      });
      return {
        email: customer.email,
        phone: customer.phone && `+${customer.phone}`,
      };
    });
  }

  /** What the customer did, in the shape of the audit log. What admins did to them is in GET /audit-logs. */
  async activity(id: string, query: AdminPageDto) {
    const { limit } = query;
    if (
      !(await this.prisma.user.findUnique({
        where: { id },
        select: { id: true },
      }))
    ) {
      throw new NotFoundException('Customer not found');
    }
    const found = await this.prisma.$queryRaw<Cursor[]>`
      SELECT l.id, ${cursorTime(ACTIVITY_TIME)} AS at FROM user_audit_logs l
      WHERE l.user_id = ${id}::uuid AND ${afterCursor(decodeCursor(query.cursor), ACTIVITY_TIME, Prisma.sql`l.id`)}
      ORDER BY l.created_at DESC, l.id DESC LIMIT ${limit + 1}`;
    const { rows, nextCursor } = pageOf(found, limit);
    const logs = await this.prisma.userAuditLog.findMany({
      where: { id: { in: rows.map((row) => row.id) } },
    });
    return {
      data: inOrderOf(rows, logs).map((log) => ({
        id: log.id,
        admin: null,
        action: log.action,
        resource: 'customer',
        resourceId: id,
        description: log.description ? maskFreeText(log.description) : '',
        result: /FAIL/.test(log.action)
          ? ('failure' as const)
          : ('success' as const),
        changes: null,
        ipAddress: log.ipAddress,
        createdAt: log.createdAt.toISOString(),
      })),
      nextCursor,
    };
  }

  /**
   * Restricts an account or lifts that. Any change signs the customer out everywhere and ends their pushes: lifting a freeze
   * ends the support-only sessions it allowed (D-039). AuthGuard refuses a restricted account whatever its sessions say; the
   * money paths check the status again under their own locks (assertAccountActive). Lifting brings no session back. Money already on its way out is not recalled.
   *
   * Lock order: the admin's own rows (holdActor), then utils/row-locks.util.ts steps 2, 4, 5, 6, as account deletion does.
   */
  async changeStatus(
    context: SignedInContext,
    id: string,
    { currentStatus, status, reason }: ChangeCustomerStatusDto,
  ) {
    if (status === currentStatus) {
      throw conflict('The account already has this status.');
    }
    await this.prisma.$transaction(async (tx) => {
      await holdActor(tx, context.actor, 'customers:manage');
      await this.lockCustomer(tx, id, (state) => {
        if (state !== currentStatus) {
          throw conflict(
            'The account changed since you opened it. Load it again.',
          );
        }
      });
      // Not through Prisma: `last_active_at` is @updatedAt there, and the customer did nothing.
      await tx.$executeRaw`
        UPDATE users SET account_status = ${status}::"AccountStatus" WHERE id = ${id}::uuid`;
      await this.signOutEverywhere(tx, id);
      await this.audit.record(tx, context, {
        action: 'customer.status_changed',
        resource: 'customer',
        resourceId: id,
        description: {
          ACTIVE: 'Lifted the restriction on an account',
          FROZEN: 'Froze an account',
          SUSPENDED: 'Suspended an account',
        }[status],
        reason,
        changes: [{ field: 'status', before: currentStatus, after: status }],
      });
    });
    return this.get(id);
  }

  async signOutAll(
    context: SignedInContext,
    id: string,
    reason: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await holdActor(tx, context.actor, 'customers:manage');
      await this.lockCustomer(tx, id);
      const ended = await this.signOutEverywhere(tx, id);
      await this.audit.record(tx, context, {
        action: 'customer.signed_out',
        resource: 'customer',
        resourceId: id,
        description: `Signed a customer out of ${ended} ${ended === 1 ? 'session' : 'sessions'}`,
        reason,
      });
    });
  }

  /** Steps 2 and 4. A closed account is refused: there is nothing left to restrict. */
  private async lockCustomer(
    tx: Prisma.TransactionClient,
    id: string,
    check: (status: AccountStatus) => void = () => undefined,
  ): Promise<void> {
    await lockProfileRow(tx, id);
    const state = await lockAccountState(tx, id);
    if (!state) throw new NotFoundException('Customer not found');
    if (state.deletedAt !== null)
      throw conflict('This account was closed by the customer.');
    check(state.accountStatus);
  }

  /** Steps 5 and 6, then the older token on the profile (locked already). How many sessions ended. */
  private async signOutEverywhere(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<number> {
    await lockActiveSessions(tx, id);
    const ended = await tx.$executeRaw`
      UPDATE user_sessions SET status = 'REVOKED' WHERE user_id = ${id}::uuid AND status = 'ACTIVE'`;
    await endDevicePush(tx, id);
    await tx.userProfile.updateMany({
      where: { userId: id, pushNotificationToken: { not: null } },
      data: { pushNotificationToken: null },
    });
    return ended;
  }

  /** When each customer was last seen: their newest activity in a full session. users.last_active_at moves with any update of the row. */
  private async lastActive(ids: string[]): Promise<Map<string, Date | null>> {
    const seen = await this.prisma.userSession.groupBy({
      by: ['userId'],
      where: { userId: { in: ids }, scope: SessionScope.FULL },
      _max: { lastActiveAt: true },
    });
    return new Map(seen.map((row) => [row.userId, row._max.lastActiveAt]));
  }

  /**
   * Per currency, never added: what the customer can spend (the ledger's latest balance) and what left it for withdrawals
   * that are not settled. O(currencies) index lookups.
   */
  private async balances(userId: string, ownCurrency: string | null) {
    const [latest, open] = await Promise.all([
      // The newest row of each currency, hopping from one to the next along (user_id, currency, sequence): the ledger
      // has a row for everything the customer ever did, and DISTINCT would read them all.
      this.prisma.$queryRaw<
        { currency: string; afterBalance: Prisma.Decimal }[]
      >`
        WITH RECURSIVE newest AS (
          (SELECT currency, after_balance FROM fiat_balance_histories
           WHERE user_id = ${userId}::uuid ORDER BY currency DESC, sequence DESC LIMIT 1)
          UNION ALL
          SELECT next.currency, next.after_balance FROM newest, LATERAL (
            SELECT currency, after_balance FROM fiat_balance_histories
            WHERE user_id = ${userId}::uuid AND currency < newest.currency
            ORDER BY currency DESC, sequence DESC LIMIT 1) next
        )
        SELECT currency, after_balance AS "afterBalance" FROM newest`,
      this.prisma.fiatTransaction.groupBy({
        by: ['currency'],
        where: {
          userId,
          type: TransactionType.WITHDRAW,
          status: { in: OPEN_STATUSES },
        },
        _sum: { totalAmount: true },
      }),
    ]);
    const zero = new Prisma.Decimal(0);
    const available = new Map(
      latest.map((row) => [row.currency, row.afterBalance]),
    );
    const locked = new Map(
      open.map((row) => [row.currency, row._sum.totalAmount ?? zero]),
    );
    const currencies = new Set([
      ...(ownCurrency ? [ownCurrency] : []),
      ...available.keys(),
      ...locked.keys(),
    ]);
    return [...currencies].sort().map((currency) => ({
      currency,
      available: fiatString(available.get(currency) ?? zero),
      locked: fiatString(locked.get(currency) ?? zero),
    }));
  }

  /** The last four of the ID number; null when it cannot be read (the vault has logged why): the rest of the page still helps. */
  private idLastFour(
    profile: Parameters<IdentityVault['readNumber']>[0],
  ): string | null {
    try {
      const number = this.vault.readNumber(profile);
      return number && number.length >= 8 ? number.slice(-4) : null;
    } catch {
      return null;
    }
  }
}

/** B314: when the customer's last failed identity check ended, and why, in our codes. */
function lastFailedCheck(rows: Parameters<typeof readChecks>[0]) {
  const failed = readChecks(rows).find(({ outcome }) => outcome === 'FAILED');
  return failed ? { at: failed.at, reasons: failed.reasons } : null;
}

function holdEnds(
  startedAt: Date | null,
  hours: number,
  now: Date,
): string | null {
  const left = holdRemainingMs(startedAt, hours, now);
  return left > 0 ? new Date(now.getTime() + left).toISOString() : null;
}

function customerRow(customer: RowRecord, lastActiveAt: Date | null) {
  return {
    id: customer.id,
    fullName: customer.fullName,
    username: customer.username,
    emailMasked: maskEmail(customer.email),
    phoneMasked: maskPhone(customer.phone),
    country: countryOf(customer.profile?.countryCode),
    status: customer.accountStatus,
    deletedAt: iso(customer.deletedAt),
    identityVerified: customer.profile?.identityVerified ?? false,
    kycStatus: customer.profile?.kycStatus ?? null,
    createdAt: customer.createdAt.toISOString(),
    lastActiveAt: iso(lastActiveAt),
  };
}
