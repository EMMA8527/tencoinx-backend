import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { WalletProviderId } from '@prisma/client';
import { WebhookService } from './webhook.service';
import {
  parseDojahWebhook,
  parseFlutterWaveWebhook,
  parseQuidaxWebhook,
} from './dto/webhook.dto';
import { SignedWebhook } from './webhook-signature.guard';

/**
 * Bodies are typed `unknown` on purpose: the global ValidationPipe skips them, and each is parsed after the signature
 * guard has passed (see dto/webhook.dto.ts).
 */
@ApiTags('webhooks')
@Controller('webhooks')
export class WebhookController {
  constructor(private readonly webhookService: WebhookService) {}

  @Post('flutterWave')
  @HttpCode(HttpStatus.OK)
  @SignedWebhook('flutterWave')
  @ApiOperation({ summary: 'FlutterWave deposit and transfer webhook' })
  handleFlutterWave(@Body() body: unknown) {
    return this.webhookService.handleFlutterWaveWebhook(
      parseFlutterWaveWebhook(body),
    );
  }

  /** OpenXSwitch's path for good. Another wallet company gets its own path and signature scheme. */
  @Post('crypto')
  @HttpCode(HttpStatus.OK)
  @SignedWebhook('openxswitch')
  @ApiOperation({ summary: 'OpenXSwitch deposit and withdraw webhook' })
  handleCryptoWebhook(@Body() body: unknown) {
    return this.webhookService.handleWalletWebhook(
      WalletProviderId.OPENXSWITCH,
      body,
    );
  }

  @Post('dojah')
  @HttpCode(HttpStatus.OK)
  @SignedWebhook('dojah')
  @ApiOperation({ summary: 'Dojah identity / KYC widget webhook' })
  handleDojahWebhook(@Body() body: unknown) {
    return this.webhookService.handleDojahWebhook(parseDojahWebhook(body));
  }

  @Post('quidax')
  @HttpCode(HttpStatus.OK)
  @SignedWebhook('quidax')
  @ApiOperation({ summary: 'Quidax Ramp buy webhook (B70)' })
  handleQuidaxWebhook(@Body() body: unknown) {
    return this.webhookService.handleQuidaxWebhook(parseQuidaxWebhook(body));
  }
}
