import { isDeepStrictEqual } from 'node:util';
import { PaymentMethodType, Prisma, TradeDirection } from '@prisma/client';
import type {
  Channel,
  CryptoChannel,
  Network,
} from '../yellowcard/yellowcard.types';
import { type AssetLimits, writeAssetLimits } from './provider-asset-limits';

/**
 * Yellow Card's three lists as rows for our tables (YC3, docs-yellowcard-design.md 1.4). Pure. Every function is O(items).
 *
 * Not every item becomes a row:
 * - `ignored`: well formed, but a kind we do not trade (card, p2p, a ramp type we do not know).
 * - `unusable`: we could not store it exactly (a country or currency that is no code, an amount finer than the column), its
 *   minimum is above its maximum, or the list holds two different versions of it. Guessing which one is right could open
 *   something that is closed.
 * Neither is stored, and a copy stored earlier is closed like one that disappeared.
 */

export interface ChannelRow {
  providerId: string;
  countryCode: string;
  currency: string;
  direction: TradeDirection;
  paymentMethod: PaymentMethodType;
  active: boolean;
  minAmount: Prisma.Decimal | null;
  maxAmount: Prisma.Decimal | null;
  settlement: Channel['settlement'];
  estimatedSettlementSeconds: Prisma.Decimal | null;
}

export interface NetworkRow {
  providerId: string;
  countryCode: string | null;
  name: string;
  code: string | null;
  accountType: PaymentMethodType | null;
  active: boolean;
  channelIds: string[];
}

export interface AssetRow {
  coin: string;
  network: string;
  active: boolean;
  requiresMemo: boolean | null;
  contractAddress: string | null;
  limits: AssetLimits;
}

export interface CatalogList<Row> {
  /** By the row's key: one entry per row. */
  readonly rows: ReadonlyMap<string, Row>;
  readonly ignored: number;
  readonly unusable: number;
}

export interface Catalog {
  readonly channels: CatalogList<ChannelRow>;
  readonly networks: CatalogList<NetworkRow>;
  readonly assets: CatalogList<AssetRow>;
}

const COUNTRY = /^[A-Z]{2}$/;
const CURRENCY = /^[A-Z]{3}$/;
/** provider_channels amounts are Decimal(38,18); the reader already allows at most 20 digits before the point. */
const MAX_STORED_DECIMALS = 18;

const METHODS = {
  bank: PaymentMethodType.BANK_TRANSFER,
  momo: PaymentMethodType.MOBILE_MONEY,
} as const;
const DIRECTIONS = {
  buy: TradeDirection.BUY,
  sell: TradeDirection.SELL,
} as const;

export function channelRows(channels: readonly Channel[]) {
  return collect(
    channels,
    (channel) => channel.id,
    (channel): ChannelRow | Skipped => {
      if (channel.direction === 'other' || channel.method === 'other') {
        return 'ignored';
      }
      const { min, max, estimatedSettlementSeconds } = channel;
      if (
        !COUNTRY.test(channel.country) ||
        !CURRENCY.test(channel.currency) ||
        ![min, max, estimatedSettlementSeconds].every(fitsColumn) ||
        (min && max && !max.isZero() && min.gt(max))
      ) {
        return 'unusable';
      }
      return {
        providerId: channel.id,
        countryCode: channel.country,
        currency: channel.currency,
        direction: DIRECTIONS[channel.direction],
        paymentMethod: METHODS[channel.method],
        active: channel.active,
        minAmount: min,
        maxAmount: max,
        settlement: channel.settlement,
        estimatedSettlementSeconds,
      };
    },
  );
}

export function networkRows(networks: readonly Network[]) {
  return collect(
    networks,
    (network) => network.id,
    (network): NetworkRow => ({
      providerId: network.id,
      countryCode: network.country,
      name: network.name,
      code: network.code,
      accountType:
        network.accountType === 'phone'
          ? PaymentMethodType.MOBILE_MONEY
          : network.accountType === 'bank'
            ? PaymentMethodType.BANK_TRANSFER
            : null,
      active: network.active,
      channelIds: [...new Set(network.channelIds)].filter(Boolean).sort(),
    }),
  );
}

export function assetRows(coins: readonly CryptoChannel[]) {
  const listed = coins.flatMap((coin) =>
    coin.networks.map((network) => ({ coin, network })),
  );
  return collect(
    listed,
    ({ coin, network }) => assetKey({ coin: coin.code, network: network.code }),
    ({ coin, network }): AssetRow => ({
      coin: coin.code,
      network: network.code,
      active: coin.active && network.active,
      requiresMemo: network.requiresMemo,
      contractAddress: network.contractAddress,
      limits: writeAssetLimits(coin),
    }),
  );
}

export function assetKey(asset: { coin: string; network: string }): string {
  return JSON.stringify([asset.coin, asset.network]);
}

/**
 * One bad answer must not close every country: a list that is empty, or holds under half as many usable rows as are active
 * now, is not applied. A list of full length whose rows say "inactive" is applied: that is Yellow Card closing, and closing
 * is always allowed. O(1).
 */
export function isSuspiciouslyShort(
  received: number,
  activeBefore: number,
): boolean {
  return received === 0 || received * 2 < activeBefore;
}

/** Whether two rows say the same, with amounts compared by value. O(fields). */
export function sameRow<Row extends object>(a: Row, b: Row): boolean {
  return isDeepStrictEqual(comparable(a), comparable(b));
}

function comparable(row: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([name, value]: [string, unknown]) => [
      name,
      Prisma.Decimal.isDecimal(value) ? value.toFixed() : value,
    ]),
  );
}

function fitsColumn(value: Prisma.Decimal | null): boolean {
  return value === null || value.decimalPlaces() <= MAX_STORED_DECIMALS;
}

type Skipped = 'ignored' | 'unusable';

/** The same item twice is one row; two versions of one item are none. */
function collect<Item, Row extends object>(
  items: readonly Item[],
  keyOf: (item: Item) => string,
  toRow: (item: Item) => Row | Skipped,
): CatalogList<Row> {
  const seen = new Map<string, Row | Skipped>();
  for (const item of items) {
    const key = keyOf(item);
    const row = toRow(item);
    const before = seen.get(key);
    if (before === undefined) seen.set(key, row);
    else if (!sameEntry(before, row)) seen.set(key, 'unusable');
  }
  const rows = new Map<string, Row>();
  let ignored = 0;
  let unusable = 0;
  for (const [key, row] of seen) {
    if (row === 'ignored') ignored += 1;
    else if (row === 'unusable') unusable += 1;
    else rows.set(key, row);
  }
  return { rows, ignored, unusable };
}

function sameEntry(a: object | Skipped, b: object | Skipped): boolean {
  return typeof a === 'object' && typeof b === 'object'
    ? sameRow(a, b)
    : a === b;
}
