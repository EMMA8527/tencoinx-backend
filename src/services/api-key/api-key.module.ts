import { Global, Module } from '@nestjs/common';
import { ApiKeyService } from './api-key.service';
import { PlatformSettingsModule } from 'src/services/platform-settings/platform-settings.module';

@Global()
@Module({
  imports: [PlatformSettingsModule],
  providers: [ApiKeyService],
  exports: [ApiKeyService],
})
export class ApiKeyModule {}
