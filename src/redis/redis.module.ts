import {
  Global,
  Inject,
  Logger,
  Module,
  OnApplicationShutdown,
  type Provider,
} from '@nestjs/common';
import Redis from 'ioredis';
import { redisConfig } from '../config/env.config';
import { REDIS_CLIENT } from './redis.constants';

/** Commands give up after this, so a Redis outage fails a request quickly instead of hanging it. */
const COMMAND_TIMEOUT_MS = 1_000;

function createRedisClient(): Redis {
  const logger = new Logger('RedisClient');
  const { url, keyPrefix } = redisConfig();
  const client = new Redis(url, {
    keyPrefix,
    commandTimeout: COMMAND_TIMEOUT_MS,
    // One retry, then the caller sees the error and decides (fail closed for money, fall back for rate limits).
    maxRetriesPerRequest: 1,
    // Reconnect forever with a capped backoff: Redis coming back must heal the app without a restart.
    retryStrategy: (attempt) => Math.min(attempt * 200, 5_000),
  });

  let lastErrorLogAt = 0;
  client.on('error', (error: Error) => {
    // ioredis emits on every reconnect attempt; one line a minute is enough.
    const now = Date.now();
    if (now - lastErrorLogAt < 60_000) return;
    lastErrorLogAt = now;
    logger.error(`Redis error: ${error.message}`);
  });
  client.on('ready', () => logger.log('Redis connected'));
  return client;
}

const RedisClientProvider: Provider = {
  provide: REDIS_CLIENT,
  useFactory: createRedisClient,
};

/** The app's own Redis connection (locks, rate limits). Bull opens its own connections from the same REDIS_URL. */
@Global()
@Module({
  providers: [RedisClientProvider],
  exports: [REDIS_CLIENT],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async onApplicationShutdown(): Promise<void> {
    await this.redis.quit().catch(() => this.redis.disconnect());
  }
}
