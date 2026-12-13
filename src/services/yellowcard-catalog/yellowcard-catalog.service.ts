import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, TradeProviderId } from '@prisma/client';
import type Redis from 'ioredis';
import { PrismaService } from '../../prisma/prisma.service';
import { acquireLease } from '../../redis/redis-lock';
import { REDIS_CLIENT } from '../../redis/redis.constants';
import { redactForLog } from '../../utils/text.util';
import { YellowCardService } from '../yellowcard/yellowcard.service';
import {
  type YellowCardEnvironment,
  YellowCardUnavailableException,
} from '../yellowcard/yellowcard-environment';
import {
  assetKey,
  assetRows,
  type Catalog,
  channelRows,
  isSuspiciouslyShort,
  networkRows,
  sameRow,
} from './catalog-rows';

/** Older than this, the copy is not traded on (docs-yellowcard-design.md 1.4). */
export const CATALOG_MAX_AGE_MS = 60 * 60 * 1000;

const PROVIDER = TradeProviderId.YELLOW_CARD;
const RUN_LOCK_KEY = 'yellowcard:catalog-sync:lock';
/** Past the slowest run: three reads at once, each up to 3 tries of 10 s, then one transaction of at most 30 s. */
const RUN_LOCK_TTL_MS = 5 * 60 * 1000;
const APPLY_TIMEOUT_MS = 30_000;

type ListName = keyof Catalog;
/** What one sync did to one table. */
export interface TableChanges {
  created: number;
  changed: number;
  closed: number;
  unchanged: number;
}

export type CatalogSyncResult =
  | { kind: 'applied'; changes: Record<ListName, TableChanges> }
  /** Everything below changed nothing. */
  | { kind: 'not-set-up' }
  | { kind: 'busy' }
  /** Yellow Card did not give a usable answer for this list. */
  | { kind: 'no-answer'; list: ListName }
  | { kind: 'too-short'; list: ListName; received: number; active: number }
  /** The settings changed while we were asking, so the lists may be of two environments. */
  | { kind: 'environment-changed' }
  /** A sync that asked later was saved first. */
  | { kind: 'superseded' };

type NotApplied = Exclude<CatalogSyncResult, { kind: 'applied' }>;

/** Leaves the transaction, undoing it, with the reason. */
class Abandoned extends Error {
  constructor(readonly result: NotApplied) {
    super(result.kind);
  }
}

/**
 * Keeps our copy of what Yellow Card offers (YC3, docs-yellowcard-design.md 1.4): channels, networks, and coins with their
 * networks. It can close something, never open a country: a route is turned on by a person, and countryReadiness decides.
 *
 * - The three lists are fetched first and saved in one transaction, so the copy is never half old and half new, and its age
 *   (provider_catalog_syncs.synced_at) is true for all of it.
 * - No usable answer, a 503 or a suspiciously short list changes nothing; the copy then ages, and after CATALOG_MAX_AGE_MS
 *   nothing trades on it.
 * - One run at a time across instances (a Redis lease). Should two still overlap, the sync row's lock puts them in order and
 *   the one that asked earlier is dropped.
 */
@Injectable()
export class YellowCardCatalogService {
  private readonly logger = new Logger(YellowCardCatalogService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly yellowCard: YellowCardService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * One sync, now: the job's work, and the entry point for code that needs a fresh copy.
   * `acceptShorterLists`: a person has confirmed with Yellow Card that it really offers that much less. An empty list is
   * refused even then. Throws only for our own failures (the database, Redis), having changed nothing.
   */
  async sync(
    options: { acceptShorterLists?: boolean } = {},
  ): Promise<CatalogSyncResult> {
    const environment = await this.yellowCard.callableEnvironment();
    if (!environment) return { kind: 'not-set-up' };

    const lease = await acquireLease(this.redis, RUN_LOCK_KEY, RUN_LOCK_TTL_MS);
    if (!lease) return { kind: 'busy' };
    try {
      const result = await this.fetchAndApply(
        environment,
        options.acceptShorterLists === true,
      );
      await this.report(result);
      return result;
    } catch (error) {
      // The settings were removed while we were asking; nothing was saved.
      if (error instanceof YellowCardUnavailableException) {
        return { kind: 'not-set-up' };
      }
      throw error;
    } finally {
      await lease.release().catch((error: unknown) => {
        this.logger.warn(
          `Catalog sync lock release failed (it expires on its own): ${redactForLog(error)}`,
        );
      });
    }
  }

  private async fetchAndApply(
    environment: YellowCardEnvironment,
    acceptShorterLists: boolean,
  ): Promise<CatalogSyncResult> {
    const askedAt = new Date();
    const [channels, networks, coins] = await Promise.all([
      this.yellowCard.channels(),
      this.yellowCard.networks(),
      this.yellowCard.cryptoChannels(),
    ]);
    if (channels.kind !== 'ok') return { kind: 'no-answer', list: 'channels' };
    if (networks.kind !== 'ok') return { kind: 'no-answer', list: 'networks' };
    if (coins.kind !== 'ok') return { kind: 'no-answer', list: 'assets' };
    if ((await this.yellowCard.callableEnvironment()) !== environment) {
      return { kind: 'environment-changed' };
    }

    const catalog: Catalog = {
      channels: channelRows(channels.value),
      networks: networkRows(networks.value),
      assets: assetRows(coins.value),
    };
    for (const name of ['channels', 'networks', 'assets'] as const) {
      const { unusable } = catalog[name];
      if (unusable > 0) {
        this.logger.error(
          `Yellow Card catalog: ${unusable} ${name} are contradictory or cannot be stored; they are treated as closed`,
        );
      }
    }
    try {
      const changes = await this.prisma.$transaction(
        (tx) =>
          apply(tx, catalog, { environment, askedAt, acceptShorterLists }),
        { timeout: APPLY_TIMEOUT_MS },
      );
      return { kind: 'applied', changes };
    } catch (error) {
      if (error instanceof Abandoned) return error.result;
      throw error;
    }
  }

  private async report(result: CatalogSyncResult): Promise<void> {
    if (result.kind === 'applied') {
      const lists = Object.entries(result.changes).map(
        ([name, c]) =>
          `${name} +${c.created} ~${c.changed} -${c.closed} =${c.unchanged}`,
      );
      this.logger.log(`Yellow Card catalog synced: ${lists.join(', ')}`);
      return;
    }
    if (result.kind === 'too-short') {
      this.logger.error(
        `Yellow Card catalog not applied: it lists ${result.received} usable ${result.list}, and ${result.active} are active now. If that is right, sync with acceptShorterLists`,
      );
    } else {
      this.logger.warn(
        `Yellow Card catalog not applied: ${result.kind}${result.kind === 'no-answer' ? ` for ${result.list}` : ''}`,
      );
    }
    const last = await this.prisma.providerCatalogSync.findUnique({
      where: { provider: PROVIDER },
      select: { syncedAt: true },
    });
    if (!last || Date.now() - last.syncedAt.getTime() > CATALOG_MAX_AGE_MS) {
      this.logger.error(
        `Yellow Card catalog is too old to trade on: last synced ${last?.syncedAt.toISOString() ?? 'never'}`,
      );
    }
  }
}

/** Everything one sync writes. Throws Abandoned, undoing it all, when the lists must not be applied. */
async function apply(
  tx: Prisma.TransactionClient,
  catalog: Catalog,
  run: {
    environment: YellowCardEnvironment;
    askedAt: Date;
    acceptShorterLists: boolean;
  },
): Promise<Record<ListName, TableChanges>> {
  const { environment, askedAt } = run;
  const provider = PROVIDER;
  // First: the sync row's lock. Whoever waits here finds the later time and stops.
  const claimed = await tx.providerCatalogSync.updateMany({
    where: { provider, syncedAt: { lt: askedAt } },
    data: { syncedAt: askedAt },
  });
  if (claimed.count === 0) {
    const first = await tx.providerCatalogSync.createMany({
      data: [{ provider, environment, syncedAt: askedAt }],
      skipDuplicates: true,
    });
    if (first.count === 0) throw new Abandoned({ kind: 'superseded' });
  }
  const before = await tx.providerCatalogSync.findUniqueOrThrow({
    where: { provider },
  });
  // Another environment's catalog says nothing about how long this one should be.
  const comparable = before.environment === environment;

  const where = { provider };
  const omit = {
    provider: true,
    lastSeenAt: true,
    changedAt: true,
    createdAt: true,
  } as const;
  const channels = diff(
    catalog.channels.rows,
    await tx.providerChannel.findMany({ where, omit }),
    (row) => row.providerId,
  );
  const networks = diff(
    catalog.networks.rows,
    await tx.providerNetwork.findMany({ where, omit }),
    (row) => row.providerId,
  );
  const assets = diff(
    catalog.assets.rows,
    await tx.providerAsset.findMany({ where, omit }),
    (row) => assetKey(row),
  );
  for (const [list, { received, activeBefore }] of [
    ['channels', channels],
    ['networks', networks],
    ['assets', assets],
  ] as const) {
    const active = comparable && !run.acceptShorterLists ? activeBefore : 0;
    if (isSuspiciouslyShort(received, active)) {
      throw new Abandoned({
        kind: 'too-short',
        list,
        received,
        active: activeBefore,
      });
    }
  }

  await write(tx.providerChannel, channels, askedAt);
  await write(tx.providerNetwork, networks, askedAt);
  await write(tx.providerAsset, assets, askedAt);
  await tx.providerCatalogSync.update({ where, data: { environment } });
  return {
    channels: countsOf(channels),
    networks: countsOf(networks),
    assets: countsOf(assets),
  };
}

interface Diff<Row> {
  created: Row[];
  changed: { id: string; row: Row }[];
  /** Ids of active rows the list no longer has. */
  closed: string[];
  unchanged: string[];
  received: number;
  activeBefore: number;
}

/** What turns `stored` into `rows`, without deleting anything. O(rows + stored). */
function diff<
  Row extends object,
  Stored extends { id: string; active: boolean },
>(
  rows: ReadonlyMap<string, Row>,
  stored: readonly Stored[],
  keyOf: (row: Stored) => string,
): Diff<Row> {
  const result: Diff<Row> = {
    created: [],
    changed: [],
    closed: [],
    unchanged: [],
    received: rows.size,
    activeBefore: stored.filter((row) => row.active).length,
  };
  const known = new Set<string>();
  for (const before of stored) {
    const { id, ...fields } = before;
    const key = keyOf(before);
    const row = rows.get(key);
    known.add(key);
    if (!row) {
      if (before.active) result.closed.push(id);
    } else if (sameRow<object>(fields, row)) result.unchanged.push(id);
    else result.changed.push({ id, row });
  }
  for (const [key, row] of rows) if (!known.has(key)) result.created.push(row);
  return result;
}

interface Stamps {
  lastSeenAt: Date;
  changedAt: Date;
}

/** The part of a Prisma model the sync writes through, the same for the three tables. */
interface CatalogTable<Row> {
  createMany(args: {
    data: (Row & Stamps & { provider: TradeProviderId })[];
  }): Promise<unknown>;
  update(args: { where: { id: string }; data: Row & Stamps }): Promise<unknown>;
  updateMany(args: {
    where: { id: { in: string[] } };
    data: Partial<Stamps> & { active?: boolean };
  }): Promise<unknown>;
}

/** Three statements, plus one per changed row: between syncs a handful change. */
async function write<Row extends object>(
  table: CatalogTable<Row>,
  { created, changed, closed, unchanged }: Diff<Row>,
  now: Date,
): Promise<void> {
  const stamps: Stamps = { lastSeenAt: now, changedAt: now };
  await table.createMany({
    data: created.map((row) => ({ ...row, ...stamps, provider: PROVIDER })),
  });
  for (const { id, row } of changed) {
    await table.update({ where: { id }, data: { ...row, ...stamps } });
  }
  await table.updateMany({
    where: { id: { in: closed } },
    data: { active: false, changedAt: now },
  });
  await table.updateMany({
    where: { id: { in: unchanged } },
    data: { lastSeenAt: now },
  });
}

function countsOf(diff: Diff<object>): TableChanges {
  return {
    created: diff.created.length,
    changed: diff.changed.length,
    closed: diff.closed.length,
    unchanged: diff.unchanged.length,
  };
}
