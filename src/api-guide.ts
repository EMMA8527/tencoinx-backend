import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { isProductionServer } from './config/env.config';

/**
 * The guide to the customers' API at /api/docs. Not on a production server (B310): it lists every route and every field to
 * anybody who asks. Whether it was set up.
 */
export function setUpApiGuide(app: INestApplication): boolean {
  if (isProductionServer()) return false;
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
  return true;
}
