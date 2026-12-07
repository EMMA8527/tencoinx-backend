import 'dotenv/config';
import { NestFactory, Reflector } from '@nestjs/core';
import { AppModule } from './app.module';
import { ClassSerializerInterceptor, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.use(helmet());
  app.enableCors({
    origin: process.env.CORS_ORIGIN?.split(',') ?? [
      'http://localhost:3001',
      'http://127.0.0.1:3001',
    ],
    credentials: true,
  });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
      disableErrorMessages: false,
    }),
  );

  app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)));
  app.useGlobalFilters(new HttpExceptionFilter());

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
        description: 'Session token returned from sign-in verification or PIN sign-in',
      },
      'session-token',
    )
    .addTag('auth', 'Registration, sign-in, and credential recovery')
    .addTag('user', 'Authenticated user profile and account settings')
    .addTag('profile', 'Bank accounts, push tokens, and notification preferences')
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
