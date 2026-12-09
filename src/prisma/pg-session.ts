import type { Pool, PoolConfig } from 'pg';

/**
 * Every database session runs in UTC.
 *
 * @prisma/adapter-pg sends a Date as UTC digits without an offset and ignores the offset Postgres prints back, so
 * timestamptz values are only exact when the session time zone is UTC. Pinning it here makes that a property of the app
 * instead of a server setting someone can change.
 */
const SESSION_TIME_ZONE = 'UTC';
const TIME_ZONE_OPTION = `-c TimeZone=${SESSION_TIME_ZONE}`;

/** `config` with the UTC session option added, keeping any `options` already in the connection string. */
export function utcSessionPoolConfig(config: PoolConfig): PoolConfig {
  let connectionString = config.connectionString;
  let existing = config.options?.trim() ?? '';

  // pg lets the URL's `options` override the config's, so move them out of the URL and append to them.
  if (connectionString && /[?&]options=/.test(connectionString)) {
    const url = new URL(connectionString);
    const fromUrl = url.searchParams.get('options')?.trim();
    url.searchParams.delete('options');
    connectionString = url.toString();
    existing = [existing, fromUrl].filter(Boolean).join(' ');
  }

  // The last `-c` setting wins in Postgres, so ours goes last.
  return {
    ...config,
    ...(connectionString ? { connectionString } : {}),
    options: [existing, TIME_ZONE_OPTION].filter(Boolean).join(' '),
  };
}

/** Throws unless the pool's sessions are in UTC, e.g. because a proxy such as PgBouncer dropped the option. */
export async function assertSessionTimeZone(pool: Pick<Pool, 'query'>): Promise<void> {
  const { rows } = await pool.query<{ TimeZone: string }>('SHOW TimeZone');
  const actual = rows[0]?.TimeZone;
  if (actual !== SESSION_TIME_ZONE && actual !== 'Etc/UTC') {
    throw new Error(`Database session TimeZone is "${actual}", expected ${SESSION_TIME_ZONE}`);
  }
}
