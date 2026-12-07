import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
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

@Injectable()
export class CountryPaymentConfigService implements OnModuleInit {
  private readonly logger = new Logger(CountryPaymentConfigService.name);
  private readonly cache = new Map<string, CountryPaymentConfig>();

  constructor(private readonly prisma: PrismaService) { }

  async onModuleInit() {
    await this.refreshCache();
  }

  async refreshCache() {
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

    this.cache.clear();

    for (const config of configs) {
      const countryCode = normalizeCountryCode(config.countryCode);
      this.cache.set(countryCode, {
        countryCode,
        currencyCode: config.currencyCode,
        paymentMethods: this.parsePaymentMethods(config.paymentMethods),
        depositEnabled: config.depositEnabled,
        withdrawEnabled: config.withdrawEnabled,
      });
    }

    this.logger.log(`Loaded ${this.cache.size} active country payment configs`);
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

  supportsMethod(
    countryCode: string,
    method: CountryPaymentMethod,
  ): boolean {
    const config = this.getConfig(countryCode);
    return config?.paymentMethods.includes(method) ?? false;
  }

  getCurrency(countryCode: string): string | undefined {
    return this.getConfig(countryCode)?.currencyCode;
  }

  private parsePaymentMethods(raw: unknown): CountryPaymentMethod[] {
    if (!Array.isArray(raw)) {
      return [];
    }

    const allowed: CountryPaymentMethod[] = [
      CountryPaymentMethod.BANK_TRANSFER,
      CountryPaymentMethod.MOBILE_MONEY,
      CountryPaymentMethod.CARD,
    ];

    return raw.filter(
      (method): method is CountryPaymentMethod =>
        typeof method === 'string' &&
        allowed.includes(method?.toLowerCase() as CountryPaymentMethod),
    );
  }
}
