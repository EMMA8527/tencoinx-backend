import { Global, Module } from '@nestjs/common';
import { TradeableAssetService } from './tradeable-asset.service';

@Global()
@Module({
  providers: [TradeableAssetService],
  exports: [TradeableAssetService],
})
export class TradeableAssetModule { }
