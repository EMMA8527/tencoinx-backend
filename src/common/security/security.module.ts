import { Global, Module } from '@nestjs/common';
import { PinAttemptService } from './pin-attempts.service';

/** Request-independent security services shared by every module (the PIN lockout). Needs RedisModule. */
@Global()
@Module({
  providers: [PinAttemptService],
  exports: [PinAttemptService],
})
export class SecurityModule {}
