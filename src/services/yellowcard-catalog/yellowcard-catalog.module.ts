import { Module } from '@nestjs/common';
import { YellowcardModule } from '../yellowcard/yellowcard.module';
import { YellowCardCatalogService } from './yellowcard-catalog.service';

/** PrismaService and REDIS_CLIENT are global. */
@Module({
  imports: [YellowcardModule],
  providers: [YellowCardCatalogService],
  exports: [YellowCardCatalogService],
})
export class YellowCardCatalogModule {}
