import { IsObject, IsOptional, IsString } from 'class-validator';
import { OpenXSwitchWebhookEvent } from 'src/modules/crypto/lib/types';
import type {
  FlutterWaveChargeData,
  FlutterWaveTransferData,
  FlutterWaveVirtualAccountMetaData,
} from './../../../services/flutterwave/flutterwave.types';

export class FlutterWaveWebhookDTO {
  @IsString()
  @IsOptional()
  event?: string;

  @IsString()
  @IsOptional()
  'event.type'?: string;

  @IsObject()
  @IsOptional()
  data?: FlutterWaveChargeData | FlutterWaveTransferData | any;

  @IsObject()
  @IsOptional()
  meta_data?: FlutterWaveVirtualAccountMetaData;
}

export class CryptoWebhookDTO implements OpenXSwitchWebhookEvent {
  @IsString()
  requestId: string;

  @IsString()
  method: string;

  @IsObject()
  params: any;
}
