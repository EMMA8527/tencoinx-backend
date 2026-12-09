function intFromEnv(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * Every running instance opens its own pool, so keep
 * instances x DB_CONNECTION_LIMIT below the server's max_connections, leaving room for the admin dashboard and migrations.
 * On Lambda each concurrent execution is an instance: use a small limit, or a pooler.
 */
export const databaseConfig = () => ({
  url: process.env.DATABASE_URL?.trim() ?? '',
  connectionLimit: intFromEnv('DB_CONNECTION_LIMIT', 10),
  connectTimeoutMs: intFromEnv('DB_CONNECT_TIMEOUT_MS', 10_000),
  queryTimeoutMs: intFromEnv('DB_QUERY_TIMEOUT_MS', 30_000),
  idleTimeoutMs: 300_000,
  connectAttempts: 5,
  connectRetryDelayMs: 1_000,
  // Prisma's own defaults (2s / 5s) fail as soon as the pool is busy.
  transactionMaxWaitMs: 5_000,
  transactionTimeoutMs: 15_000,
});
