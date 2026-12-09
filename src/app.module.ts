import { Module } from '@nestjs/common';
import { WebhookModule } from './modules/webhook/webhook.module';
import { AuthenticationModule } from './modules/authentication/authentication.module';
import { PrismaModule } from './prisma/prisma.module';
import { UserModule } from './modules/user/user.module';
import { ProfileModule } from './modules/profile/profile.module';
import { KycModule } from './modules/kyc/kyc.module';
import { APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ResponseInterceptor } from './common/interceptor/response.interceptor';
import { MiscModule } from './modules/misc/misc.module';
import { PayModule } from './modules/pay/pay.module';
import { CryptoModule } from './modules/crypto/crypto.module';
import { CountryPaymentModule } from './services/country-payment/country-payment.module';
import { NotificationModule } from './services/notification/notification.module';
import { ApiKeyModule } from './services/api-key/api-key.module';
import { OpenXSwitchModule } from './services/openxswitch/openxswitch.module';
import { PlatformSettingsModule } from './services/platform-settings/platform-settings.module';
import { TradeableAssetModule } from './services/tradeable-asset/tradeable-asset.module';
import { ExchangeRateModule } from './services/exchange-rate/exchange-rate.module';
import { MarketModule } from './modules/market/market.module';
import { StorableTextPipe } from './common/pipes/storable-text.pipe';
import { AppController } from './app.controller';

@Module({
  imports: [
    PrismaModule,
    ApiKeyModule,
    PlatformSettingsModule,
    TradeableAssetModule,
    ExchangeRateModule,
    OpenXSwitchModule,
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
  ],
  controllers: [AppController],
  providers: [
    { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
    { provide: APP_PIPE, useClass: StorableTextPipe },
  ],
})
export class AppModule { }
