import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // Read directly rather than with env(): `prisma generate` must also work where no database is configured.
  datasource: { url: process.env.DATABASE_URL },
});
