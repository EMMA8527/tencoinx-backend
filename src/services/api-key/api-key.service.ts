import { Injectable, Logger } from '@nestjs/common';
import type { PlatformSetting } from '@prisma/client';
import { redactForLog } from 'src/utils/text.util';
import { PlatformSettingsService } from 'src/services/platform-settings/platform-settings.service';

export interface ApiKeyConfig {
  flutterWaveBaseUrl: string;
  flutterWaveSecretKey: string;
  flutterWaveWebhookSecret: string;
  openxswitchApiKey: string;
  openxswitchAccountId: string;
  openxswitchWebhookSecret: string;
  dojahWidgetId: string;
  dojahAppId: string;
  dojahSecretKey: string;
  dojahWebhookSecret: string;
  dojahBaseUrl: string;
  /** Which environment the Yellow Card keys are for, as stored: not checked here. */
  yellowcardEnvironment: string;
  yellowcardApiKey: string;
  yellowcardSecretKey: string;
  quidaxPrivateKey: string;
  quidaxWebhookSecret: string;
  coinmarketcapApiKey: string;
  termiiBaseUrl: string;
  termiiApiKey: string;
  termiiSenderId: string;
}

/** Providers that send us webhooks. */
export type WebhookProvider =
  | 'flutterWave'
  | 'openxswitch'
  | 'dojah'
  | 'quidax';

export interface PublicSettings {
  dojah_widget_id: string | null;
}

export interface IFlutterWaveApiKeysConfig {
  baseUrl: string;
  secretKey: string;
}

/** The provider settings record, or null when it could not be read. */
type ProviderSettings = Pick<
  PlatformSetting,
  | 'flutterWaveBaseUrl'
  | 'flutterWaveSecretKey'
  | 'flutterWaveWebhookSecret'
  | 'openxswitchApiKey'
  | 'openxswitchAccountId'
  | 'openxswitchWebhookSecret'
  | 'dojahWidgetId'
  | 'dojahAppId'
  | 'dojahSecretKey'
  | 'dojahWebhookSecret'
  | 'dojahBaseUrl'
  | 'yellowcardEnvironment'
  | 'yellowcardApiKey'
  | 'yellowcardSecretKey'
  | 'quidaxPrivateKey'
  | 'quidaxWebhookSecret'
  | 'coinmarketcapApiKey'
  | 'termiiBaseUrl'
  | 'termiiApiKey'
  | 'termiiSenderId'
>;

/** The first non-blank value, trimmed; '' when there is none. */
function firstSet(...values: (string | null | undefined)[]): string {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

@Injectable()
export class ApiKeyService {
  private readonly logger = new Logger(ApiKeyService.name);

  constructor(
    private readonly platformSettingsService: PlatformSettingsService,
  ) {}

  /**
   * Provider keys, read on demand from the `platform_settings` record (edited under Integrations in the admin).
   * Only Quidax and Termii also fall back to environment variables; every other provider has no environment fallback, so
   * when the record cannot be read those keys are empty and their calls refuse as "not configured".
   */
  async getApiKeys(): Promise<ApiKeyConfig> {
    let doc: ProviderSettings | null = null;
    try {
      doc = await this.platformSettingsService.getRecord();
    } catch (error) {
      this.logger.error(
        `Failed to read provider keys from platform settings; only the Quidax and Termii environment fallbacks apply: ${redactForLog(error)}`,
      );
    }

    return {
      flutterWaveBaseUrl: firstSet(
        doc?.flutterWaveBaseUrl,
        'https://api.flutterwave.com/v3',
      ),
      flutterWaveSecretKey: firstSet(doc?.flutterWaveSecretKey),
      flutterWaveWebhookSecret: firstSet(doc?.flutterWaveWebhookSecret),
      openxswitchApiKey: firstSet(doc?.openxswitchApiKey),
      openxswitchAccountId: firstSet(doc?.openxswitchAccountId),
      openxswitchWebhookSecret: firstSet(doc?.openxswitchWebhookSecret),
      dojahWidgetId: firstSet(doc?.dojahWidgetId),
      dojahAppId: firstSet(doc?.dojahAppId),
      dojahSecretKey: firstSet(doc?.dojahSecretKey),
      dojahWebhookSecret: firstSet(doc?.dojahWebhookSecret),
      dojahBaseUrl: firstSet(doc?.dojahBaseUrl, 'https://api.dojah.io'),
      // No default: a guess could send production keys from the wrong place, or trade on the sandbox (B216).
      yellowcardEnvironment: firstSet(doc?.yellowcardEnvironment),
      yellowcardApiKey: firstSet(doc?.yellowcardApiKey),
      yellowcardSecretKey: firstSet(doc?.yellowcardSecretKey),
      quidaxPrivateKey: firstSet(
        doc?.quidaxPrivateKey,
        process.env.QUIDAX_PRIVATE_KEY,
      ),
      // No environment fallback: a webhook secret or paid API key lives in the settings record only.
      quidaxWebhookSecret: firstSet(doc?.quidaxWebhookSecret),
      coinmarketcapApiKey: firstSet(doc?.coinmarketcapApiKey),
      termiiBaseUrl: firstSet(
        doc?.termiiBaseUrl,
        process.env.TERMII_BASE_URL,
        'https://api.ng.termii.com/api',
      ),
      termiiApiKey: firstSet(doc?.termiiApiKey, process.env.TERMII_API_KEY),
      termiiSenderId: firstSet(doc?.termiiSenderId),
    };
  }

  /** Secret used to check a provider's webhooks; empty when it is not configured. */
  async getWebhookSecret(provider: WebhookProvider): Promise<string> {
    const keys = await this.getApiKeys();
    return keys[`${provider}WebhookSecret`];
  }

  async getFlutterWaveConfig(): Promise<IFlutterWaveApiKeysConfig> {
    const keys = await this.getApiKeys();
    return {
      baseUrl: keys.flutterWaveBaseUrl.replace(/\/$/, ''),
      secretKey: keys.flutterWaveSecretKey,
    };
  }

  async getOpenXSwitchConfig(): Promise<{ apiKey: string; accountId: string }> {
    const keys = await this.getApiKeys();
    return {
      apiKey: keys.openxswitchApiKey,
      accountId: keys.openxswitchAccountId,
    };
  }

  async getDojahConfig(): Promise<{
    baseUrl: string;
    appId: string;
    secretKey: string;
    widgetId: string;
  }> {
    const keys = await this.getApiKeys();
    return {
      baseUrl: keys.dojahBaseUrl.replace(/\/$/, ''),
      appId: keys.dojahAppId,
      secretKey: keys.dojahSecretKey,
      widgetId: keys.dojahWidgetId,
    };
  }

  /** As stored, from one read of the row, so the environment and the keys belong together. Checked by YellowCardService. */
  async getYellowCardConfig(): Promise<{
    environment: string;
    apiKey: string;
    secretKey: string;
  }> {
    const keys = await this.getApiKeys();
    return {
      environment: keys.yellowcardEnvironment,
      apiKey: keys.yellowcardApiKey,
      secretKey: keys.yellowcardSecretKey,
    };
  }

  async getQuidaxConfig(): Promise<{ privateKey: string }> {
    const keys = await this.getApiKeys();
    return { privateKey: keys.quidaxPrivateKey };
  }

  /** The CoinMarketCap pro API key (B21); '' when none is set, and market data then uses the keyless endpoint. */
  async getCoinMarketCapApiKey(): Promise<string> {
    const keys = await this.getApiKeys();
    return keys.coinmarketcapApiKey;
  }

  async getTermiiConfig(): Promise<{
    baseUrl: string;
    apiKey: string;
    senderId: string;
  }> {
    const keys = await this.getApiKeys();
    return {
      baseUrl: keys.termiiBaseUrl.replace(/\/$/, ''),
      apiKey: keys.termiiApiKey,
      senderId: keys.termiiSenderId,
    };
  }

  /**
   * Settings object returned to user on /user/me.
   * Only includes `dojah_widget_id`.
   */
  async getPublicSettings(): Promise<PublicSettings> {
    const keys = await this.getApiKeys();
    return {
      dojah_widget_id: keys.dojahWidgetId || null,
    };
  }
}
