import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  LaunchCheck,
  PaymentMethodType,
  Prisma,
  TradeDirection,
  TradeProviderId,
} from '@prisma/client';
import { yellowCardServerEnvironment } from '../../../config/env.config';
import { PrismaService } from '../../../prisma/prisma.service';
import { yellowCardNetwork } from '../../../services/yellowcard/yellowcard-networks';
import { CRYPTO_COINS } from '../../../services/yellowcard/yellowcard.types';
import { redactForLog } from '../../../utils/text.util';
import { canonicalChain, canonicalTokenSymbol } from '../lib/chains';
import { type ChainIndex, lookupChain } from '../wallets/chain-index';
import { WalletProviders } from '../wallets/wallet-providers.service';
import {
  type ReadinessFacts,
  readinessFailures,
  type ReadinessFailure,
  type ReadinessScope,
} from './country-readiness';
import { customerFieldsWeCannotFill } from './yellowcard-customer';

const PROVIDER = TradeProviderId.YELLOW_CARD;
/** How long the trade path trusts an answer. Turning a route off is never cached (TradeRoutes). */
const CACHE_MS = 60 * 1000;
const COUNTRY = /^[A-Z]{2}$/;

/** One confirmation by a person. The scope is part of the type: the database refuses any other combination. */
export type LaunchCheckRecord = {
  countryCode: string;
  passed: boolean;
  /** Where the proof is: a ticket, a letter, trade references. No customer details. */
  evidence: string;
  recordedBy: string;
} & (
  | {
      check: typeof LaunchCheck.SMS_DELIVERY | typeof LaunchCheck.IDENTITY_FLOW;
    }
  | { check: typeof LaunchCheck.REFUND_ROUTE; paymentMethod: PaymentMethodType }
  | {
      check: typeof LaunchCheck.LIVE_TRADE;
      direction: TradeDirection;
      paymentMethod: PaymentMethodType;
    }
);

/**
 * Gathers the facts for readinessFailures (YC3). Yellow Card only: Quidax routes never come here.
 * It reads; the one thing it writes is a person's confirmation. It never turns a route on.
 */
@Injectable()
export class CountryReadinessService {
  private readonly logger = new Logger(CountryReadinessService.name);
  /** One entry per enabled Yellow Card route that was asked about: at most countries x 2 x methods. */
  private readonly recent = new Map<
    string,
    { at: number; failures: Promise<ReadinessFailure[]> }
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly walletProviders: WalletProviders,
  ) {}

  /** Everything that still stands between this country and trading, worked out now. Empty: ready. */
  async countryReadiness(
    countryCode: string,
    direction: TradeDirection,
    paymentMethod: PaymentMethodType,
  ): Promise<ReadinessFailure[]> {
    const scope = {
      countryCode: countryCode.trim().toUpperCase(),
      direction,
      paymentMethod,
    };
    return readinessFailures(scope, await this.facts(scope));
  }

  /**
   * As countryReadiness, but an answer up to CACHE_MS old, shared by callers at the same moment. For the trade path. A
   * check that throws is not kept, and the caller must then refuse the trade.
   */
  recentReadiness(scope: ReadinessScope): Promise<ReadinessFailure[]> {
    const { countryCode, direction, paymentMethod } = scope;
    const key = `${countryCode}/${direction}/${paymentMethod}`;
    const known = this.recent.get(key);
    const now = Date.now();
    if (known && now - known.at < CACHE_MS) return known.failures;
    const failures = this.countryReadiness(
      countryCode,
      direction,
      paymentMethod,
    );
    this.recent.set(key, { at: now, failures });
    failures.catch(() => {
      if (this.recent.get(key)?.failures === failures) this.recent.delete(key);
    });
    return failures;
  }

  /**
   * Stores what a person confirmed, or withdrew (`passed: false`). Always a new row; the newest decides. Whoever calls this
   * has checked that the person may: there is no route to it yet.
   */
  async recordLaunchCheck(record: LaunchCheckRecord): Promise<void> {
    const countryCode = record.countryCode.trim().toUpperCase();
    const evidence = record.evidence.trim();
    const recordedBy = record.recordedBy.trim();
    if (!COUNTRY.test(countryCode) || !evidence || !recordedBy) {
      throw new BadRequestException(
        'A launch check needs a two-letter country, the evidence, and who confirmed it',
      );
    }
    await this.prisma.countryLaunchCheck.create({
      data: {
        countryCode,
        check: record.check,
        direction:
          record.check === LaunchCheck.LIVE_TRADE
            ? record.direction
            : record.check === LaunchCheck.REFUND_ROUTE
              ? TradeDirection.BUY
              : null,
        paymentMethod: 'paymentMethod' in record ? record.paymentMethod : null,
        passed: record.passed,
        evidence,
        recordedBy,
      },
    });
    this.recent.clear();
    this.logger.log(
      `Launch check ${record.check} for ${countryCode} recorded: ${record.passed ? 'passed' : 'withdrawn'}`,
    );
  }

  private async facts(scope: ReadinessScope): Promise<ReadinessFacts> {
    const now = new Date();
    const { countryCode, direction, paymentMethod } = scope;
    const [catalog, channels, configs, route, sharedCoins, confirmed] =
      await Promise.all([
        this.prisma.providerCatalogSync.findUnique({
          where: { provider: PROVIDER },
          select: { environment: true, syncedAt: true },
        }),
        this.prisma.providerChannel.findMany({
          where: {
            provider: PROVIDER,
            countryCode,
            direction,
            paymentMethod,
            active: true,
          },
          select: {
            providerId: true,
            currency: true,
            minAmount: true,
            maxAmount: true,
          },
          orderBy: { providerId: 'asc' },
        }),
        this.prisma.fiatCurrencyConfig.findMany({
          where: {
            countryCode: { equals: countryCode, mode: 'insensitive' },
            isActive: true,
          },
          select: {
            currencyCode: true,
            kycTiers: {
              select: {
                level: true,
                dailyLimitLocal: true,
                monthlyLimitLocal: true,
              },
              orderBy: { level: 'asc' },
            },
          },
        }),
        this.prisma.tradeRoute.findUnique({
          where: {
            countryCode_direction_paymentMethod: {
              countryCode,
              direction,
              paymentMethod,
            },
            provider: PROVIDER,
          },
          select: { minAmount: true, maxAmount: true, currency: true },
        }),
        this.sharedCoins(direction),
        this.confirmed(scope),
      ]);
    const [networks, rates] = await Promise.all([
      this.prisma.providerNetwork.findMany({
        where: {
          provider: PROVIDER,
          active: true,
          accountType: paymentMethod,
          channelIds: { hasSome: channels.map((c) => c.providerId) },
        },
        select: { channelIds: true },
      }),
      this.prisma.exchangeRate.findMany({
        where: {
          currency: {
            in: configs.map((c) => c.currencyCode.trim().toUpperCase()),
          },
        },
        select: { currency: true, syncedAt: true },
      }),
    ]);
    return {
      now,
      serverEnvironment: yellowCardServerEnvironment(),
      catalog,
      channels,
      channelsWithNetwork: new Set(networks.flatMap((n) => n.channelIds)),
      configs,
      route,
      ratesSyncedAt: new Map(rates.map((r) => [r.currency, r.syncedAt])),
      sharedCoins,
      missingCustomerFields: this.missingCustomerFields(countryCode),
      confirmed,
    };
  }

  private missingCustomerFields(countryCode: string) {
    return customerFieldsWeCannotFill(countryCode);
  }

  /** The checks confirmed for this scope: of each kind, the newest record decides. O(records of the country). */
  private async confirmed(scope: ReadinessScope): Promise<Set<LaunchCheck>> {
    const { countryCode, direction, paymentMethod } = scope;
    const records = await this.prisma.countryLaunchCheck.findMany({
      where: {
        countryCode,
        AND: [
          { OR: [{ direction: null }, { direction }] },
          { OR: [{ paymentMethod: null }, { paymentMethod }] },
        ],
      },
      select: { check: true, passed: true },
      orderBy: [{ recordedAt: 'asc' }, { id: 'asc' }],
    });
    const newest = new Map(records.map((r) => [r.check, r.passed]));
    return new Set(
      [...newest].filter(([, passed]) => passed).map(([check]) => check),
    );
  }

  /**
   * Item 9: the coins Yellow Card has on, on a network one of our chains maps to, that our asset list has on for this
   * direction on that chain, and that the company of new wallets lists there. An address that may need a memo does not count (only a
   * plain "no" does). Null when that list cannot be read. O(assets + tokens).
   */
  private async sharedCoins(
    direction: TradeDirection,
  ): Promise<{ limits: Prisma.JsonValue }[] | null> {
    const [offered, ours] = await Promise.all([
      this.prisma.providerAsset.findMany({
        where: {
          provider: PROVIDER,
          active: true,
          requiresMemo: false,
          coin: { in: [...CRYPTO_COINS] },
        },
        select: { coin: true, network: true, limits: true },
      }),
      this.prisma.tradeableAsset.findMany({
        where:
          direction === TradeDirection.BUY
            ? { buyEnabled: true }
            : { sellEnabled: true },
        select: {
          symbol: true,
          blockchains: {
            where: { isActive: true },
            select: { blockchain: true },
          },
        },
      }),
    ]);

    let index: ChainIndex;
    let tokens: unknown[];
    try {
      const { chains } = await this.walletProviders.forNewWallets();
      index = await chains.snapshot();
      tokens = await chains.supportedTokens();
    } catch (error) {
      this.logger.warn(
        `Readiness: the wallet company's coin list is unavailable: ${redactForLog(error)}`,
      );
      return null;
    }
    const listed = listedCoins(tokens);

    const usable = new Set<string>();
    for (const asset of ours) {
      const coin = canonicalTokenSymbol(asset.symbol);
      for (const { blockchain } of asset.blockchains) {
        const found = lookupChain(index, blockchain);
        if (found.kind !== 'found') continue;
        const { chain } = found.chain;
        const network = yellowCardNetwork(chain);
        if (network && listed.has(`${coin}/${chain}`)) {
          usable.add(`${coin}/${network}`);
        }
      }
    }
    return offered.filter(({ coin, network }) =>
      usable.has(`${coin}/${network}`),
    );
  }
}

/** "COIN/chain-slug" for every coin in GET /crypto/tokens-with-chains. Entries of another shape are skipped. */
function listedCoins(tokens: readonly unknown[]): Set<string> {
  const listed = new Set<string>();
  for (const token of tokens) {
    if (!isRecord(token) || typeof token.symbol !== 'string') continue;
    if (!Array.isArray(token.blockchains)) continue;
    for (const entry of token.blockchains as unknown[]) {
      if (isRecord(entry) && typeof entry.slug === 'string') {
        listed.add(
          `${canonicalTokenSymbol(token.symbol)}/${canonicalChain(entry.slug)}`,
        );
      }
    }
  }
  return listed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
