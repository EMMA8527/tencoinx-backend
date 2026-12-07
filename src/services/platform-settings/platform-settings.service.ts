import { Injectable, Logger } from '@nestjs/common';
import { PlatformSetting } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';

export const PLATFORM_SETTINGS_KEY = 'default';

/** The admin dashboard writes settings straight to the DB, so cached values are only trusted this long. */
const CACHE_TTL_MS = 15 * 1000;

export const PLATFORM_FEATURES = [
  'fiatWithdrawalsEnabled',
  'cryptoWithdrawalsEnabled',
  'fiatDepositsEnabled',
  'fiatSendEnabled',
  'cryptoDepositsEnabled',
  'tradingEnabled',
  'cardsEnabled',
] as const;

export type PlatformFeature = (typeof PLATFORM_FEATURES)[number];

/** Features that can also be switched off for a single user on their profile. */
export const PROFILE_FEATURES = [
  'fiatWithdrawalsEnabled',
  'cryptoWithdrawalsEnabled',
  'fiatDepositsEnabled',
  'fiatSendEnabled',
  'cryptoDepositsEnabled',
  'tradingEnabled',
] as const satisfies readonly PlatformFeature[];

export type ProfileFeature = (typeof PROFILE_FEATURES)[number];

const TRANSACTION_LIMIT_FIELDS = [
  'cryptoBuyMin',
  'cryptoBuyMax',
  'cryptoSellMin',
  'cryptoSellMax',
  'cryptoSendMin',
  'cryptoSendMax',
  'cryptoConvertMin',
  'cryptoConvertMax',
  'fiatDepositMax',
  'fiatWithdrawMin',
  'fiatWithdrawMax',
  'fiatSendMin',
  'fiatSendMax',
  'cardFundMin',
  'cardFundMax',
  'cardWithdrawMin',
  'cardWithdrawMax',
] as const;

/** Fee percentages; a missing value (older settings records) falls back to the schema default. */
const FEE_DEFAULTS = {
  fiatWithdrawFeePercent: 0,
  cryptoBuyFeePercent: 0,
  cryptoSellFeePercent: 0,
} as const;

type FeeField = keyof typeof FEE_DEFAULTS;

const PUBLIC_FIELDS = [
  ...PLATFORM_FEATURES,
  'maintenanceMode',
  'maintenanceMessage',
  ...TRANSACTION_LIMIT_FIELDS,
  ...(Object.keys(FEE_DEFAULTS) as FeeField[]),
] as const;

export type PlatformStatus = Omit<
  Pick<PlatformSetting, (typeof PUBLIC_FIELDS)[number]>,
  PlatformFeature | FeeField
> &
  Record<PlatformFeature, boolean> &
  Record<FeeField, number>;

const LEGACY_API_KEY_FIELDS: Record<string, keyof PlatformSetting> = {
  FLUTTERWAVE_BASE_URL: 'flutterWaveBaseUrl',
  FLUTTERWAVE_SECRET_KEY: 'flutterWaveSecretKey',
  OPENXSWITCH_API_KEY: 'openxswitchApiKey',
  OPENXSWITCH_ACCOUNT_ID: 'openxswitchAccountId',
  DOJAH_WIDGET_ID: 'dojahWidgetId',
  DOJAH_APP_ID: 'dojahAppId',
  DOJAH_SECRET_KEY: 'dojahSecretKey',
  DOJAH_BASE_URL: 'dojahBaseUrl',
  YELLOWCARD_BASE_URL: 'yellowcardBaseUrl',
  YELLOWCARD_API_KEY: 'yellowcardApiKey',
  YELLOWCARD_SECRET_KEY: 'yellowcardSecretKey',
  QUIDAX_PRIVATE_KEY: 'quidaxPrivateKey',
  TERMII_BASE_URL: 'termiiBaseUrl',
  TERMII_API_KEY: 'termiiApiKey',
  TERMII_SENDER_ID: 'termiiSenderId',
};

@Injectable()
export class PlatformSettingsService {
  private readonly logger = new Logger(PlatformSettingsService.name);

  private cache: { status: PlatformStatus; loadedAt: number } | null = null;
  private loading: Promise<PlatformStatus> | null = null;

  constructor(private readonly prisma: PrismaService) { }

  /** Served from memory and reloaded from the DB once the cached copy is older than `CACHE_TTL_MS`. */
  async getStatus(): Promise<PlatformStatus> {
    if (this.cache && Date.now() - this.cache.loadedAt < CACHE_TTL_MS) {
      return this.cache.status;
    }

    if (!this.loading) {
      this.loading = this.load().finally(() => {
        this.loading = null;
      });
    }

    return this.loading;
  }

  /** Full settings record, including API keys. Never expose this publicly. */
  async getRecord(): Promise<PlatformSetting> {
    const existing = await this.prisma.platformSetting.findUnique({
      where: { key: PLATFORM_SETTINGS_KEY },
    });
    if (existing) return existing;

    return this.prisma.platformSetting.upsert({
      where: { key: PLATFORM_SETTINGS_KEY },
      update: {},
      create: {
        ...(await this.readLegacyApiKeys()),
        key: PLATFORM_SETTINGS_KEY,
        modifiedBy: 'SYSTEM',
      },
    });
  }

  private async load(): Promise<PlatformStatus> {
    try {
      const status = this.toStatus(await this.getRecord());
      this.cache = { status, loadedAt: Date.now() };
      return status;
    } catch (error: any) {
      this.logger.error(`Failed to load platform settings: ${error?.message}`);
      if (this.cache) return this.cache.status;
      throw error;
    }
  }

  private toStatus(record: PlatformSetting): PlatformStatus {
    const status = Object.fromEntries(
      PUBLIC_FIELDS.map((field) => [field, record[field]]),
    ) as PlatformStatus;
    for (const feature of PLATFORM_FEATURES) {
      status[feature] = record[feature] ?? true;
    }
    for (const [field, fallback] of Object.entries(FEE_DEFAULTS) as [FeeField, number][]) {
      status[field] = record[field] ?? fallback;
    }
    return status;
  }

  /** One-time copy of keys from the old `api_keys` collection. */
  private async readLegacyApiKeys(): Promise<Partial<PlatformSetting>> {
    try {
      const res: any = await this.prisma.$runCommandRaw({
        find: 'api_keys',
        sort: { createdAt: -1 },
        limit: 1,
      });
      const doc = res?.cursor?.firstBatch?.[0];
      if (!doc) return {};

      return Object.fromEntries(
        Object.entries(LEGACY_API_KEY_FIELDS)
          .filter(([legacyField]) => typeof doc[legacyField] === 'string')
          .map(([legacyField, field]) => [field, doc[legacyField]]),
      );
    } catch (error: any) {
      this.logger.warn(`Could not read legacy api_keys collection: ${error?.message}`);
      return {};
    }
  }
}
