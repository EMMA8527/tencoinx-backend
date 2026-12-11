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

/** Percentages of the transaction amount. */
const FEE_FIELDS = ['fiatWithdrawFeePercent', 'cryptoBuyFeePercent'] as const;

/**
 * B111 (D-014): there is no crypto sell fee. Quidax pays the customer's bank directly, so the platform has nothing to take
 * a fee from. `platform_settings.crypto_sell_fee_percent` is kept (the admin shows it; expand/contract, AGENTS.md §8),
 * but it is never read: the public status always reports 0, so a shipped app that reads the field shows no fee.
 */
export const CRYPTO_SELL_FEE_PERCENT = 0;

/**
 * D-013, B28.1 F6: the agreement versions in force. Public, so the app can show and send them; a sign-up checks them
 * against a fresh read (currentAgreementVersions), not this cached copy.
 */
const AGREEMENT_FIELDS = ['termsVersion', 'privacyVersion'] as const;

/** Public fields returned exactly as stored. */
const AS_STORED_FIELDS = [
  ...PLATFORM_FEATURES,
  'maintenanceMode',
  'maintenanceMessage',
  ...AGREEMENT_FIELDS,
] as const;

/** The Terms and Conditions and Privacy Policy versions in force. */
export type AgreementVersions = Pick<
  PlatformSetting,
  (typeof AGREEMENT_FIELDS)[number]
>;

const NUMBER_FIELDS = [...TRANSACTION_LIMIT_FIELDS, ...FEE_FIELDS] as const;

/** Public settings; limits and fees are plain numbers. */
export type PlatformStatus = Pick<
  PlatformSetting,
  (typeof AS_STORED_FIELDS)[number]
> &
  Record<(typeof NUMBER_FIELDS)[number], number> & {
    cryptoSellFeePercent: typeof CRYPTO_SELL_FEE_PERCENT;
  };

@Injectable()
export class PlatformSettingsService {
  private readonly logger = new Logger(PlatformSettingsService.name);

  private cache: { status: PlatformStatus; loadedAt: number } | null = null;
  private loading: Promise<PlatformStatus> | null = null;

  constructor(private readonly prisma: PrismaService) {}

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

  /**
   * Full settings record, including API keys. Never expose this publicly.
   * On an empty table the defaults row is created with INSERT ... ON CONFLICT DO NOTHING and then read back (B22), so any
   * number of first reads at once all get the one row; none fails on the unique key, whoever inserts it first.
   */
  async getRecord(): Promise<PlatformSetting> {
    const existing = await this.prisma.platformSetting.findUnique({
      where: { key: PLATFORM_SETTINGS_KEY },
    });
    if (existing) return existing;

    await this.prisma.platformSetting.createMany({
      data: [{ key: PLATFORM_SETTINGS_KEY, modifiedBy: 'SYSTEM' }],
      skipDuplicates: true,
    });
    return this.prisma.platformSetting.findUniqueOrThrow({
      where: { key: PLATFORM_SETTINGS_KEY },
    });
  }

  /**
   * The agreement versions in force, read from the database (not the 15-second cache), so a sign-up is held to what the
   * admin set and stores exactly that. One indexed read.
   */
  async currentAgreementVersions(): Promise<AgreementVersions> {
    const { termsVersion, privacyVersion } = await this.getRecord();
    return { termsVersion, privacyVersion };
  }

  private async load(): Promise<PlatformStatus> {
    try {
      const status = this.toStatus(await this.getRecord());
      this.cache = { status, loadedAt: Date.now() };
      return status;
    } catch (error) {
      this.logger.error(
        `Failed to load platform settings: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (this.cache) return this.cache.status;
      throw error;
    }
  }

  private toStatus(record: PlatformSetting): PlatformStatus {
    return {
      ...Object.fromEntries(
        AS_STORED_FIELDS.map((field) => [field, record[field]]),
      ),
      ...Object.fromEntries(
        NUMBER_FIELDS.map((field) => [field, record[field].toNumber()]),
      ),
      cryptoSellFeePercent: CRYPTO_SELL_FEE_PERCENT,
    } as PlatformStatus;
  }
}
