import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { countryConfigCacheMs } from '../../config/env.config';
import { PrismaService } from '../../prisma/prisma.service';
import { redactForLog } from '../../utils/text.util';
import { normalizeCountryCode } from '../flutterwave/flutterwave.constants';

export enum CountryPaymentMethod {
  BANK_TRANSFER = 'bank_transfer',
  MOBILE_MONEY = 'mobile_money',
  CARD = 'card',
}

export type CountryPaymentConfig = {
  countryCode: string;
  currencyCode: string;
  paymentMethods: CountryPaymentMethod[];
  depositEnabled: boolean;
  withdrawEnabled: boolean;
};

const ALLOWED_METHODS: ReadonlyMap<string, CountryPaymentMethod> = new Map(
  Object.values(CountryPaymentMethod).map((method) => [method, method]),
);

/**
 * The active country payment configs, served from memory because FlutterWaveService reads them synchronously.
 *
 * B44: the admin edits fiat_currency_configs directly in the shared database, with no call to this service, so the
 * copy is re-read every COUNTRY_CONFIG_CACHE_SECONDS (default 30). A failed re-read keeps the last good copy and is
 * logged; a refresh never runs twice at once; the new copy replaces the old in one assignment, so a reader never sees
 * a half-filled map.
 */
@Injectable()
export class CountryPaymentConfigService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(CountryPaymentConfigService.name);
  private cache = new Map<string, CountryPaymentConfig>();
  private timer: NodeJS.Timeout | null = null;
  private refreshing: Promise<void> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit() {
    await this.refreshCache();
    this.timer = setInterval(() => {
      void this.refreshCache().catch((error: unknown) => {
        this.logger.error(
          `Country payment configs not refreshed, the last copy stays: ${redactForLog(error)}`,
        );
      });
    }, countryConfigCacheMs());
    // Never keeps the process alive on its own.
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Re-reads the configs now. Concurrent callers share one read. */
  refreshCache(): Promise<void> {
    this.refreshing ??= this.load().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async load() {
    const configs = await this.prisma.fiatCurrencyConfig.findMany({
      where: { isActive: true },
      select: {
        countryCode: true,
        currencyCode: true,
        paymentMethods: true,
        depositEnabled: true,
        withdrawEnabled: true,
      },
    });

    const next = new Map<string, CountryPaymentConfig>();
    for (const config of configs) {
      const countryCode = normalizeCountryCode(config.countryCode);
      next.set(countryCode, {
        countryCode,
        currencyCode: config.currencyCode,
        paymentMethods: this.parsePaymentMethods(config.paymentMethods),
        depositEnabled: config.depositEnabled,
        withdrawEnabled: config.withdrawEnabled,
      });
    }

    const changed = next.size !== this.cache.size;
    this.cache = next;
    if (changed) {
      this.logger.log(`Loaded ${next.size} active country payment configs`);
    }
  }

  getConfig(countryCode: string): CountryPaymentConfig | undefined {
    return this.cache.get(normalizeCountryCode(countryCode));
  }

  supportsVirtualAccount(countryCode: string): boolean {
    const config = this.getConfig(countryCode);
    if (!config?.depositEnabled) {
      return false;
    }
    return config.paymentMethods.includes(CountryPaymentMethod.BANK_TRANSFER);
  }

  supportsMobileMoney(countryCode: string): boolean {
    return this.supportsMethod(countryCode, CountryPaymentMethod.MOBILE_MONEY);
  }

  supportsMethod(countryCode: string, method: CountryPaymentMethod): boolean {
    const config = this.getConfig(countryCode);
    return config?.paymentMethods.includes(method) ?? false;
  }

  getCurrency(countryCode: string): string | undefined {
    return this.getConfig(countryCode)?.currencyCode;
  }

  /**
   * Known methods only, normalised to their enum value. The old filter compared lower-cased but kept the original text,
   * so "BANK_TRANSFER" passed the filter and then failed every includes() check. Deduplicated; O(n).
   */
  private parsePaymentMethods(raw: unknown): CountryPaymentMethod[] {
    if (!Array.isArray(raw)) {
      return [];
    }
    const methods = new Set<CountryPaymentMethod>();
    for (const value of raw) {
      const method =
        typeof value === 'string'
          ? ALLOWED_METHODS.get(value.trim().toLowerCase())
          : undefined;
      if (method) methods.add(method);
    }
    return [...methods];
  }
}
