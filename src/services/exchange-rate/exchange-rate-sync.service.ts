import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { PrismaService } from '../../prisma/prisma.service';
import { acquireLease } from '../../redis/redis-lock';
import { REDIS_CLIENT } from '../../redis/redis.constants';
import { redactForLog } from '../../utils/text.util';
import { YellowCardUnavailableException } from '../yellowcard/yellowcard-environment';
import { YellowCardService } from '../yellowcard/yellowcard.service';
import { chooseRate, decideRate } from './exchange-rate-choice';

const RUN_LOCK_KEY = 'yellowcard:rates-sync:lock';
/** Renewed before each currency; one currency takes at most 3 tries of 10 s. */
const RUN_LOCK_TTL_MS = 2 * 60 * 1000;

/** What the sync did with one currency. Only `updated` touched exchange_rates. */
export type RateOutcome =
  | 'updated'
  /** Far from the stored rate: kept aside until it holds (exchange-rate-choice.ts). */
  | 'held'
  /** Yellow Card answered without a usable rate for it. */
  | 'not-quoted'
  | 'no-answer'
  /** A later sync had already stored one. */
  | 'superseded';

export type RatesSyncResult =
  | { kind: 'ran'; currencies: Record<string, RateOutcome> }
  | { kind: 'not-set-up' }
  | { kind: 'busy' };

/**
 * Keeps exchange_rates fresh from Yellow Card, for the currencies of our active countries (YC3, B229). What customers see
 * (GET /rates, the trade rates, the USD value of balances) comes from this table; prices of orders never do.
 *
 * Currencies are independent: one that fails keeps its stored rate, which ages visibly (synced_at), and the rest go on. A
 * rate is stored exactly as sent, both sides (B230).
 */
@Injectable()
export class ExchangeRateSyncService {
  private readonly logger = new Logger(ExchangeRateSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly yellowCard: YellowCardService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /** One sync, now. Throws only for our own failures. One Yellow Card request per currency, one after another. */
  async sync(now: () => Date = () => new Date()): Promise<RatesSyncResult> {
    const environment = await this.yellowCard.callableEnvironment();
    if (!environment) return { kind: 'not-set-up' };

    const lease = await acquireLease(this.redis, RUN_LOCK_KEY, RUN_LOCK_TTL_MS);
    if (!lease) return { kind: 'busy' };
    try {
      const currencies: Record<string, RateOutcome> = {};
      for (const [currency, countries] of await this.servedCurrencies()) {
        // Lost: another run may have started. The rest is its work now.
        if (!(await lease.extend(RUN_LOCK_TTL_MS))) break;
        currencies[currency] = await this.syncCurrency(
          currency,
          countries,
          now(),
        );
      }
      this.report(currencies);
      return { kind: 'ran', currencies };
    } catch (error) {
      // The settings were removed during the run. The currencies already done keep their new rates.
      if (error instanceof YellowCardUnavailableException) {
        return { kind: 'not-set-up' };
      }
      throw error;
    } finally {
      await lease.release().catch((error: unknown) => {
        this.logger.warn(
          `Rates sync lock release failed (it expires on its own): ${redactForLog(error)}`,
        );
      });
    }
  }

  /** Currency to the countries that use it, from the active country configs. USD is 1 by definition (ExchangeRateService). */
  private async servedCurrencies(): Promise<Map<string, Set<string>>> {
    const configs = await this.prisma.fiatCurrencyConfig.findMany({
      where: { isActive: true },
      select: { countryCode: true, currencyCode: true },
      orderBy: { currencyCode: 'asc' },
    });
    const served = new Map<string, Set<string>>();
    for (const config of configs) {
      const currency = config.currencyCode.trim().toUpperCase();
      if (currency === 'USD') continue;
      const countries = served.get(currency) ?? new Set();
      countries.add(config.countryCode.trim().toUpperCase());
      served.set(currency, countries);
    }
    return served;
  }

  private async syncCurrency(
    currency: string,
    countries: ReadonlySet<string>,
    now: Date,
  ): Promise<RateOutcome> {
    const answer = await this.yellowCard.rates(currency);
    if (answer.kind !== 'ok') return 'no-answer';

    const where = { currency };
    const [stored, held] = await Promise.all([
      this.prisma.exchangeRate.findUnique({ where }),
      this.prisma.exchangeRateHold.findUnique({ where }),
    ]);
    const rate = chooseRate(answer.value, {
      currency,
      countries,
      storedLocale: stored?.locale ?? null,
    });
    if (!rate) return 'not-quoted';

    const decision = decideRate({ next: rate, stored, held, now });
    const { buy, sell } = rate;
    if (decision.kind === 'hold') {
      const { firstSeenAt, timesSeen } = decision;
      const hold = { buy, sell, firstSeenAt, timesSeen, lastSeenAt: now };
      await this.prisma.exchangeRateHold.upsert({
        where,
        create: { currency, ...hold },
        update: hold,
      });
      this.logger.error(
        `Yellow Card's ${currency} rate is held back: ${pair(rate)}, stored ${stored ? pair(stored) : 'none'}; seen ${timesSeen} time(s) since ${firstSeenAt.toISOString()}. It is taken if it stays`,
      );
      return 'held';
    }

    const data = {
      buy,
      sell,
      locale: rate.locale,
      rateId: rate.rateId,
      source: 'YELLOWCARD',
      providerUpdatedAt: rate.updatedAt,
      syncedAt: now,
    } satisfies Prisma.ExchangeRateUpdateInput;
    const written = await this.prisma.$transaction(async (tx) => {
      const { count } = stored
        ? await tx.exchangeRate.updateMany({
            where: { currency, syncedAt: { lt: now } },
            data,
          })
        : await tx.exchangeRate.createMany({
            data: [{ currency, ...data }],
            skipDuplicates: true,
          });
      if (count > 0) await tx.exchangeRateHold.deleteMany({ where });
      return count > 0;
    });
    if (!written) return 'superseded';
    if (decision.afterHold) {
      this.logger.warn(
        `Yellow Card's ${currency} rate was held back and has stayed: now ${pair(rate)}, before ${stored ? pair(stored) : 'none'}`,
      );
    }
    return 'updated';
  }

  private report(currencies: Record<string, RateOutcome>): void {
    const missed = Object.entries(currencies).filter(
      ([, outcome]) => outcome !== 'updated',
    );
    const updated = Object.keys(currencies).length - missed.length;
    if (missed.length === 0) {
      this.logger.log(`Exchange rates synced: ${updated}`);
      return;
    }
    this.logger.warn(
      `Exchange rates synced: ${updated}; not updated: ${missed.map(([currency, outcome]) => `${currency} (${outcome})`).join(', ')}`,
    );
  }
}

function pair(rate: { buy: Prisma.Decimal; sell: Prisma.Decimal }): string {
  return `buy ${rate.buy.toFixed()} sell ${rate.sell.toFixed()}`;
}
