import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { configureApp } from './app.setup';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Webhook signatures are computed over the exact bytes received.
    rawBody: true,
  });
  configureApp(app);

  const swaggerConfig = new DocumentBuilder()
    .setTitle('TencoinX API')
    .setDescription(
      'TencoinX backend REST API. Successful responses are wrapped as `{ success: true, ...data }`. Authenticated routes require `Authorization: Bearer <sessionToken>`.',
    )
    .setVersion('1.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'SessionToken',
        description:
          'Session token returned from sign-in verification or PIN sign-in',
      },
      'session-token',
    )
    .addTag('auth', 'Registration, sign-in, and credential recovery')
    .addTag('user', 'Authenticated user profile and account settings')
    .addTag(
      'profile',
      'Bank accounts, push tokens, and notification preferences',
    )
    .addTag('pay', 'Wallet pay flow — deposit, withdraw, send, request')
    .addTag('kyc', 'Identity verification via Dojah')
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('api/docs', app, document, {
    swaggerOptions: { persistAuthorization: true },
  });

  const PORT = process.env.PORT || 10000;
  await app.listen(PORT, () => {
    console.log(`PORT:${PORT}`);
    console.log(`Swagger docs: http://localhost:${PORT}/api/docs`);
  });
}
bootstrap();
