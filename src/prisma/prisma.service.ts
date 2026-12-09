import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { databaseConfig } from './database.config';
import { assertSessionTimeZone, utcSessionPoolConfig } from './pg-session';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);
  private readonly pool: Pool;

  constructor() {
    const config = databaseConfig();
    if (!config.url) {
      throw new Error('DATABASE_URL is not set');
    }

    // TLS follows the connection string (sslmode=...), so certificate checks are never switched off in code.
    const pool = new Pool(
      utcSessionPoolConfig({
        connectionString: config.url,
        max: config.connectionLimit,
        idleTimeoutMillis: config.idleTimeoutMs,
        connectionTimeoutMillis: config.connectTimeoutMs,
        // The server cancels first; a client-side timeout alone leaves the write running, and it can still commit.
        statement_timeout: config.queryTimeoutMs,
        query_timeout: config.queryTimeoutMs + 5_000,
      }),
    );

    super({
      adapter: new PrismaPg(pool),
      // The default format prints query arguments, which hold personal data and secret hashes.
      errorFormat: 'minimal',
      transactionOptions: {
        maxWait: config.transactionMaxWaitMs,
        timeout: config.transactionTimeoutMs,
      },
    });

    this.pool = pool;
    // An idle client can lose its connection at any time; without a listener that would crash the process.
    this.pool.on('error', (error) => this.logger.error(`Idle database connection failed: ${error.message}`));
  }

  async onModuleInit() {
    await this.connectWithRetry();
    await assertSessionTimeZone(this.pool);
  }

  async onModuleDestroy() {
    await this.$disconnect();
    await this.pool.end();
  }

  private async connectWithRetry() {
    const { connectAttempts, connectRetryDelayMs } = databaseConfig();

    for (let attempt = 1; ; attempt++) {
      try {
        // $connect does not open a connection with a driver adapter, so run a query.
        await this.pool.query('SELECT 1');
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`Database connection attempt ${attempt}/${connectAttempts} failed: ${message}`);
        if (attempt >= connectAttempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, connectRetryDelayMs * 2 ** (attempt - 1)));
      }
    }
  }
}
