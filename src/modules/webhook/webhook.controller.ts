import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { WebhookService } from './webhook.service';
import { CryptoWebhookDTO, FlutterWaveWebhookDTO } from './dto/webhook.dto';

@ApiTags('webhooks')
@Controller('webhooks')
export class WebhookController {
  constructor(private readonly webhookService: WebhookService) {}

  @Post('flutterWave')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'FlutterWave deposit webhook' })
  handleFlutterWave(@Body() body: FlutterWaveWebhookDTO) {
    return this.webhookService.handleFlutterWaveWebhook(body);
  }

  @Post('crypto')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'OpenXSwitch deposit and withdraw webhook' })
  handleCryptoWebhook(@Req() req: Request, @Body() body: CryptoWebhookDTO) {
    return this.webhookService.handleCryptoWebhook(body);
  }

  @Post('dojah')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Dojah identity / KYC widget webhook' })
  handleDojahWebhook(@Req() req: Request, @Body() body: Record<string, any>) {
    const signature =
      (req.headers['x-dojah-signature'] as string) ||
      (req.headers['x-dojah-signature-v2'] as string) ||
      (req.headers['x-signature'] as string);
    return this.webhookService.handleDojahWebhook(body, signature);
  }
}
