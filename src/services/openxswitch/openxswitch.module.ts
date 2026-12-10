import { Global, Module } from '@nestjs/common';
import { OpenXSwitchService } from './openxswitch.service';
import { OpenXSwitchChains } from './openxswitch-chains';
import { ApiKeyModule } from '../api-key/api-key.module';
import { PrismaModule } from 'src/prisma/prisma.module';

@Global()
@Module({
  imports: [PrismaModule, ApiKeyModule],
  providers: [
    OpenXSwitchService,
    {
      provide: 'OpenXSwitchLib',
      useFactory: (openxService: OpenXSwitchService) => openxService.client,
      inject: [OpenXSwitchService],
    },
    OpenXSwitchChains,
  ],
  exports: [OpenXSwitchService, 'OpenXSwitchLib', OpenXSwitchChains],
})
export class OpenXSwitchModule {}
