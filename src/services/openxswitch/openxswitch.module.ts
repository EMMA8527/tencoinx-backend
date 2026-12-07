import { Global, Module } from '@nestjs/common';
import { OpenXSwitchService } from './openxswitch.service';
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
  ],
  exports: [OpenXSwitchService, 'OpenXSwitchLib'],
})
export class OpenXSwitchModule {}
