import { Module } from '@nestjs/common';
import { WebhookModule } from './modules/webhook/webhook.module';
import { AuthenticationModule } from './modules/authentication/authentication.module';
import { PrismaModule } from './prisma/prisma.module';
import { UserModule } from './modules/user/user.module';
import { ProfileModule } from './modules/profile/profile.module';
import { KycModule } from './modules/kyc/kyc.module';
import { APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { BullModule } from '@nestjs/bull';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ThrottlerModule } from '@nestjs/throttler';
import type Redis from 'ioredis';
import { redisConfig, throttleConfig } from './config/env.config';
import { RedisModule } from './redis/redis.module';
import { REDIS_CLIENT } from './redis/redis.constants';
import { QueueModule } from './queue/queue.module';
import { SecurityModule } from './common/security/security.module';
import { AppThrottlerGuard } from './common/throttle/app-throttler.guard';
import { RedisThrottlerStorage } from './common/throttle/redis-throttler.storage';
import {
  defaultDestinationTracker,
  defaultIdentityTracker,
  hasDestinationThrottle,
  hasIdentityThrottle,
} from './common/throttle/auth-throttle.decorator';
import { ResponseInterceptor } from './common/interceptor/response.interceptor';
import { MiscModule } from './modules/misc/misc.module';
import { PayModule } from './modules/pay/pay.module';
import { CryptoModule } from './modules/crypto/crypto.module';
import { CountryPaymentModule } from './services/country-payment/country-payment.module';
import { NotificationModule } from './services/notification/notification.module';
import { ApiKeyModule } from './services/api-key/api-key.module';
import { WalletsModule } from './modules/crypto/wallets/wallets.module';
import { PlatformSettingsModule } from './services/platform-settings/platform-settings.module';
import { TradeableAssetModule } from './services/tradeable-asset/tradeable-asset.module';
import { ExchangeRateModule } from './services/exchange-rate/exchange-rate.module';
import { IdentityVaultModule } from './services/identity-vault/identity-vault.module';
import { SupportModule } from './modules/support/support.module';
import { MarketModule } from './modules/market/market.module';
import { StorableTextPipe } from './common/pipes/storable-text.pipe';
import { AdminModule } from './modules/admin/admin.module';
import { AppController } from './app.controller';

const MINUTE_MS = 60_000;

@Module({
  imports: [
    PrismaModule,
    IdentityVaultModule,
    RedisModule,
    SecurityModule,
    // Global, wildcard off: events are named constants. Many listeners per event is legitimate; warn past 200.
    EventEmitterModule.forRoot({
      global: true,
      maxListeners: 200,
      verboseMemoryLeak: true,
    }),
    // Bull keys get the app prefix too, so one Redis can serve several environments.
    BullModule.forRoot({
      redis: redisConfig().url,
      prefix: `${redisConfig().keyPrefix}bull`,
    }),
    ThrottlerModule.forRootAsync({
      inject: [REDIS_CLIENT],
      useFactory: (redis: Redis) => ({
        throttlers: [
          // Every route, per client IP.
          {
            name: 'default',
            ttl: MINUTE_MS,
            limit: () => throttleConfig().defaultPerMinute,
          },
          // Only routes marked @AuthThrottle; each preset sets its own budget and tracker.
          {
            name: 'identity',
            ttl: 15 * MINUTE_MS,
            limit: 10,
            blockDuration: 15 * MINUTE_MS,
            getTracker: defaultIdentityTracker,
            skipIf: (context) => !hasIdentityThrottle(context),
          },
          // Only code-sending routes (B61): counted by where the code goes, from any address.
          {
            name: 'destination',
            ttl: 60 * MINUTE_MS,
            limit: 10,
            blockDuration: 60 * MINUTE_MS,
            getTracker: defaultDestinationTracker,
            skipIf: (context) => !hasDestinationThrottle(context),
          },
        ],
        storage: new RedisThrottlerStorage(redis),
      }),
    }),
    QueueModule,
    ApiKeyModule,
    PlatformSettingsModule,
    TradeableAssetModule,
    ExchangeRateModule,
    WalletsModule,
    CountryPaymentModule,
    NotificationModule,
    WebhookModule,
    AuthenticationModule,
    UserModule,
    ProfileModule,
    KycModule,
    MiscModule,
    PayModule,
    CryptoModule,
    MarketModule,
    SupportModule,
    AdminModule,
  ],
  controllers: [AppController],
  providers: [
    { provide: APP_GUARD, useClass: AppThrottlerGuard },
    { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
    { provide: APP_PIPE, useClass: StorableTextPipe },
  ],
})
export class AppModule {}
