import {
  BadGatewayException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiKeyService } from '../api-key/api-key.service';

type TermiiJson = Record<string, unknown>;

@Injectable()
export class TermiiService {
  private readonly logger = new Logger(TermiiService.name);

  constructor(private readonly apiKeyService: ApiKeyService) {}

  async isConfigured(): Promise<boolean> {
    const { apiKey } = await this.apiKeyService.getTermiiConfig();
    return Boolean(apiKey);
  }

  async sendVerificationCode(phoneNumber: string, code: string): Promise<void> {
    const to = phoneNumber.replace(/\D/g, '');
    const message = `YOUR TENCOINX VERIFICATION CODE ${code}`;
    const config = await this.apiKeyService.getTermiiConfig();

    if (!config.apiKey) {
      this.logger.warn(
        `[dev sms] verification code for ${to} was not sent (configure Termii in admin integrations or set TERMII_API_KEY)`,
      );
      return;
    }

    const payload = await this.post(
      'sms/send',
      {
        to,
        from: config.senderId,
        sms: message,
        type: 'plain',
        channel: 'generic',
        api_key: config.apiKey,
      },
      config.baseUrl,
      config.apiKey,
    );

    const messageId = payload.message_id;

    console.log({
      action: "Send SMS",
      payload
    })
    if (!messageId && payload.code !== 'ok') {
      throw new BadGatewayException('Unable to send verification SMS');
    }
  }

  private async post(
    path: string,
    body: TermiiJson,
    baseUrl: string,
    apiKey: string,
  ): Promise<TermiiJson> {
    if (!apiKey) {
      throw new ServiceUnavailableException(
        'SMS service is not configured. Please try again later.',
      );
    }

    const response = await fetch(`${baseUrl}/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const payload = (await response.json().catch(() => ({}))) as TermiiJson;

    if (!response.ok) {
      this.logger.warn(
        `Termii request failed (${response.status}) ${path}: ${JSON.stringify(payload)}`,
      );
      throw new BadGatewayException(
        typeof payload.message === 'string'
          ? payload.message
          : 'Unable to send SMS. Please try again.',
      );
    }

    return payload;
  }
}
