import { Global, Module } from '@nestjs/common';
import { IdentityVault } from './identity-vault.service';

/** Global, as PrismaModule is: KYC, virtual accounts and trading all need it. */
@Global()
@Module({
  providers: [IdentityVault],
  exports: [IdentityVault],
})
export class IdentityVaultModule {}
