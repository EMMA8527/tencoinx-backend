import { Injectable, Logger } from '@nestjs/common';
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
  yellowcardBaseUrl: string;
  yellowcardApiKey: string;
  yellowcardSecretKey: string;
  quidaxPrivateKey: string;
  termiiBaseUrl: string;
  termiiApiKey: string;
  termiiSenderId: string;
}

/** Providers that send us webhooks. */
export type WebhookProvider = 'flutterWave' | 'openxswitch' | 'dojah';

export interface PublicSettings {
  dojah_widget_id: string | null;
}

export interface IFlutterWaveApiKeysConfig {
  baseUrl: string;
  secretKey: string;
}

@Injectable()
export class ApiKeyService {
  private readonly logger = new Logger(ApiKeyService.name);

  constructor(private readonly platformSettingsService: PlatformSettingsService) { }

  /**
   * Loads API keys and configurations on demand.
   * Priority: Platform settings record in `platform_settings`.
   */
  async getApiKeys(): Promise<ApiKeyConfig> {
    let rec: any = null;
    try {
      rec = await this.platformSettingsService.getRecord();
    } catch (error: any) {
      this.logger.warn(`Failed to read API keys from database, falling back to environment: ${error.message}`);
    }

    const doc = (rec || {}) as Record<string, any>;

    const flutterWaveBaseUrl =
      doc.flutterWaveBaseUrl?.trim() ||
      doc.FLUTTERWAVE_BASE_URL?.trim() ||
      'https://api.flutterWave.com/v3';

    const flutterWaveSecretKey =
      doc.flutterWaveSecretKey?.trim() ||
      doc.FLUTTERWAVE_SECRET_KEY?.trim() ||
      '';

    const openxswitchApiKey =
      doc.openxswitchApiKey?.trim() ||
      doc.OPENXSWITCH_API_KEY?.trim() ||
      '';

    const openxswitchAccountId =
      doc.openxswitchAccountId?.trim() ||
      doc.OPENXSWITCH_ACCOUNT_ID?.trim() ||
      '';

    const dojahWidgetId =
      doc.dojahWidgetId?.trim() ||
      doc.DOJAH_WIDGET_ID?.trim() ||
      '';

    const dojahAppId =
      doc.dojahAppId?.trim() ||
      doc.DOJAH_APP_ID?.trim() ||
      '';

    const dojahSecretKey =
      doc.dojahSecretKey?.trim() ||
      doc.DOJAH_SECRET_KEY?.trim() ||
      '';

    const dojahBaseUrl =
      doc.dojahBaseUrl?.trim() ||
      doc.DOJAH_BASE_URL?.trim() ||
      'https://api.dojah.io';

    const yellowcardBaseUrl =
      doc.yellowcardBaseUrl?.trim() ||
      doc.YELLOWCARD_BASE_URL?.trim() ||
      'https://sandbox.api.yellowcard.io';

    const yellowcardApiKey =
      doc.yellowcardApiKey?.trim() ||
      doc.YELLOWCARD_API_KEY?.trim() ||
      '';

    const yellowcardSecretKey =
      doc.yellowcardSecretKey?.trim() ||
      doc.YELLOWCARD_SECRET_KEY?.trim() || '';

    const quidaxPrivateKey =
      doc.quidaxPrivateKey?.trim() ||
      doc.QUIDAX_PRIVATE_KEY?.trim() ||
      process.env.QUIDAX_PRIVATE_KEY?.trim() ||
      '';

    const termiiBaseUrl =
      doc.termiiBaseUrl?.trim() ||
      doc.TERMII_BASE_URL?.trim() ||
      process.env.TERMII_BASE_URL?.trim() ||
      'https://api.ng.termii.com/api';

    const termiiApiKey =
      doc.termiiApiKey?.trim() ||
      doc.TERMII_API_KEY?.trim() ||
      process.env.TERMII_API_KEY?.trim() ||
      '';

    const termiiSenderId =
      doc.termiiSenderId?.trim() ||
      doc.TERMII_SENDER_ID?.trim();

    return {
      flutterWaveBaseUrl,
      flutterWaveSecretKey,
      flutterWaveWebhookSecret: doc.flutterWaveWebhookSecret?.trim() || '',
      openxswitchApiKey,
      openxswitchAccountId,
      openxswitchWebhookSecret: doc.openxswitchWebhookSecret?.trim() || '',
      dojahWidgetId,
      dojahAppId,
      dojahSecretKey,
      dojahWebhookSecret: doc.dojahWebhookSecret?.trim() || '',
      dojahBaseUrl,
      yellowcardBaseUrl,
      yellowcardApiKey,
      yellowcardSecretKey,
      quidaxPrivateKey,
      termiiBaseUrl,
      termiiApiKey,
      termiiSenderId,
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

  async getDojahConfig(): Promise<{ baseUrl: string; appId: string; secretKey: string; widgetId: string }> {
    const keys = await this.getApiKeys();
    return {
      baseUrl: keys.dojahBaseUrl.replace(/\/$/, ''),
      appId: keys.dojahAppId,
      secretKey: keys.dojahSecretKey,
      widgetId: keys.dojahWidgetId,
    };
  }

  async getYellowCardConfig(): Promise<{ baseUrl: string; apiKey: string; secretKey: string }> {
    const keys = await this.getApiKeys();
    return {
      baseUrl: keys.yellowcardBaseUrl.replace(/\/$/, ''),
      apiKey: keys.yellowcardApiKey,
      secretKey: keys.yellowcardSecretKey,
    };
  }

  async getQuidaxConfig(): Promise<{ privateKey: string }> {
    const keys = await this.getApiKeys();
    return { privateKey: keys.quidaxPrivateKey };
  }

  async getTermiiConfig(): Promise<{ baseUrl: string; apiKey: string; senderId: string }> {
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
