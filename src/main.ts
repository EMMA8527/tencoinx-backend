import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { setUpApiGuide } from './api-guide';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Webhook signatures are computed over the exact bytes received.
    rawBody: true,
  });
  configureApp(app);

  const hasApiGuide = setUpApiGuide(app);

  const PORT = process.env.PORT || 10000;
  await app.listen(PORT, () => {
    console.log(`PORT:${PORT}`);
    if (hasApiGuide) {
      console.log(`Swagger docs: http://localhost:${PORT}/api/docs`);
    }
  });
}
bootstrap();
