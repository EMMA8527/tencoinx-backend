import { ClassSerializerInterceptor, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { ADMIN_API_PATH, adminGate } from './common/admin/admin-gate';
import { adminApiConfig, trustProxyHops } from './config/env.config';

/**
 * Everything the running API applies to requests. main.ts and the end-to-end check (scripts/e2e) both call this, so the
 * check exercises the same pipeline as production.
 * The app must be created with `rawBody: true`: webhook signatures are computed over the exact bytes received.
 */
export function configureApp(app: NestExpressApplication): void {
  // req.ip, which the rate limits key on, is the client only when the proxies in front are trusted, and only them.
  const hops = trustProxyHops();
  if (hops > 0) app.set('trust proxy', hops);

  app.use(helmet());
  // Before CORS, body parsing and every guard. Mounted by Express's own path matching, the same the routes use, so no
  // spelling of the path that reaches a route gets past it.
  app.use(ADMIN_API_PATH, adminGate(adminApiConfig().serverKey));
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
}
