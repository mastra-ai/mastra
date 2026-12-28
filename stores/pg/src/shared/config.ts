import type { ConnectionOptions } from 'node:tls';
import type { CreateIndexOptions, RetentionConfig } from '@mastra/core/storage';
import type { ClientConfig, Pool, PoolConfig } from 'pg';

/**
 * Base configuration options shared across PostgreSQL configs.
 */
export interface PostgresBaseConfig {
  id: string;
  schemaName?: string;
  /**
   * Identifies the database and schema this store's Knowledge tables live in. `Mastra` rejects two Knowledge
   * runtimes with the same key. Set it when two stores reach different database and schemas that Mastra
   * cannot tell apart, or the same database and schema through different connection settings.
   */
  storageIsolationKey?: string;
  /** Upgrade legacy Knowledge link indexes in the background. Defaults to true on initialization.
   * Set true explicitly to also migrate on a disableInit read-only open. */
  autoMigrateKnowledgeLinkIndexes?: boolean;
  /** Per-lock wait during Knowledge setup, in milliseconds. Defaults to 2000. Setup attempts each transaction at most three times. */
  knowledgeSetupLockTimeoutMs?: number;
  /** Defaults to one transaction. Only select concurrent on a direct or session-affine connection. */
  knowledgeLinkIndexBuild?: 'transaction' | 'concurrent';
  /** Optional read-replica pool. Falls back to the writer pool when omitted. */
  readPool?: Pool;
  /**
   * When true, automatic initialization (table creation/migrations) is disabled.
   * This is useful for CI/CD pipelines where you want to:
   * 1. Run migrations explicitly during deployment (not at runtime)
   * 2. Use different credentials for schema changes vs runtime operations
   *
   * When disableInit is true:
   * - The storage will not automatically create/alter tables on first use
   * - You must call `storage.init()` explicitly in your CI/CD scripts
   *
   * @example
   * // In CI/CD script:
   * const storage = new PostgresStore({ ...config, disableInit: false });
   * await storage.init(); // Explicitly run migrations
   *
   * // In runtime application:
   * const storage = new PostgresStore({ ...config, disableInit: true });
   * // No auto-init, tables must already exist
   */
  disableInit?: boolean;
  /**
   * When true, default indexes will not be created during initialization.
   * This is useful when:
   * 1. You want to manage indexes separately or use custom indexes only
   * 2. Default indexes don't match your query patterns
   * 3. You want to reduce initialization time in development
   *
   * @default false
   */
  skipDefaultIndexes?: boolean;
  /**
   * Custom indexes to create during initialization.
   * These indexes are created in addition to default indexes (unless skipDefaultIndexes is true).
   *
   * Each index must specify which table it belongs to. The store will route each index
   * to the appropriate domain based on the table name.
   *
   * @example
   * ```typescript
   * const store = new PostgresStore({
   *   connectionString: '...',
   *   indexes: [
   *     { name: 'my_threads_type_idx', table: 'mastra_threads', columns: ['metadata->>\'type\''] },
   *     { name: 'my_messages_status_idx', table: 'mastra_messages', columns: ['metadata->>\'status\''] },
   *   ],
   * });
   * ```
   */
  indexes?: CreateIndexOptions[];
  /**
   * Opt-in, table-granular, age-based retention policies. Declare per-table
   * `maxAge` per domain (e.g. `{ memory: { messages: { maxAge: '30d' } } }`);
   * unset tables are kept forever. Wire `storage.prune()` to your own cron to
   * apply them. See {@link RetentionConfig}.
   */
  retention?: RetentionConfig;
  /**
   * For transactions with a deadline: how long, in ms, a transaction may reuse the statement and
   * lock timeouts it set instead of setting them before every statement. It saves a round trip
   * per statement; a statement may stop up to this much earlier than its deadline allows. See
   * `TransactionTimeoutOptions`. @default 0 @experimental
   */
  transactionTimeoutHeadroomMs?: number;
}

type PipelineOption = {
  /**
   * `PostgresStore` creates its pool with `pg` query pipelining (`new Pool({ pipeline: true })`). Store
   * code that groups a transaction's statements in flights, as the workflows domain's run writes do,
   * then sends each group to the server at once, and sends `BEGIN` with the first group when the
   * store code marks that group as reads and locks only (and the transaction has no deadline and
   * runs at read committed), so the transaction takes fewer round trips. Transactions that use no
   * flights take the same round trips as without the option. A pool you pass yourself gets the same
   * behavior when it was created with `pipeline: true`. `PgVector` does not take it for
   * connection-string or host configs; a Cloud SQL style config is passed to `pg` as it is.
   *
   * Do not combine it with a pool-level `query_timeout`: on a pipelined connection a timeout
   * destroys the connection, which fails every query in flight on it. When that connection had sent
   * a transaction's last statements together with `COMMIT`, the server may still commit them, so
   * the outcome of that transaction is unknown, as with any connection lost after `COMMIT` was sent.
   *
   * @default false
   * @experimental
   */
  pipeline?: boolean;
};

/**
 * Connection string configuration.
 */
export interface ConnectionStringConfig extends PostgresBaseConfig, PipelineOption {
  connectionString: string;
  ssl?: boolean | ConnectionOptions;
  max?: number;
  idleTimeoutMillis?: number;
}

/**
 * Host-based configuration.
 */
export interface HostConfig extends PostgresBaseConfig, PipelineOption {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl?: boolean | ConnectionOptions;
  max?: number;
  idleTimeoutMillis?: number;
}

/**
 * Pre-configured pg.Pool configuration.
 */
export interface PoolInstanceConfig extends PostgresBaseConfig {
  /**
   * Pre-configured writer pg.Pool instance.
   * Use this for direct control over the connection pool, or for
   * integration with libraries that expect a pg.Pool.
   *
   * @example
   * ```typescript
   * import { Pool } from 'pg';
   *
   * const pool = new Pool({ connectionString: '...' });
   * const store = new PostgresStore({ id: 'my-store', pool });
   *
   * // Use store.pool for other libraries that need a pg.Pool
   * ```
   */
  pool: Pool;
  writePool?: never;
}

/** Pre-configured writer pool using the explicit read/write naming. */
export interface WritePoolInstanceConfig extends PostgresBaseConfig {
  writePool: Pool;
  pool?: never;
}

/**
 * PostgreSQL configuration for PostgresStore.
 *
 * Accepts either:
 * - A pre-configured pg.Pool: `{ id, pool, schemaName? }`
 * - Connection string: `{ id, connectionString, ... }`
 * - Host/port config: `{ id, host, port, database, user, password, ... }`
 * - Cloud SQL connector config: `{ id, stream, ... }` (via pg.ClientConfig)
 */
export type PostgresStoreConfig =
  | PoolInstanceConfig
  | WritePoolInstanceConfig
  | ConnectionStringConfig
  | HostConfig
  | (PostgresBaseConfig & ClientConfig);

/**
 * PostgreSQL configuration for PgVector (uses pg with ConnectionOptions)
 */
export type PgVectorConfig = (ConnectionStringConfig | HostConfig | (PostgresBaseConfig & ClientConfig)) & {
  pgPoolOptions?: Omit<PoolConfig, 'connectionString'>;
};

/**
 * Type guard for pre-configured pg.Pool config
 */
export const isPoolConfig = (cfg: PostgresStoreConfig): cfg is PoolInstanceConfig => {
  return 'pool' in cfg && cfg.pool !== undefined;
};

/** Type guard for an explicitly named pre-configured writer pool. */
export const isWritePoolConfig = (cfg: PostgresStoreConfig): cfg is WritePoolInstanceConfig => {
  return 'writePool' in cfg && cfg.writePool !== undefined;
};

/**
 * Type guard for connection string config
 */
export const isConnectionStringConfig = (cfg: PostgresStoreConfig): cfg is ConnectionStringConfig => {
  return 'connectionString' in cfg && typeof cfg.connectionString === 'string';
};

/**
 * Type guard for host-based config
 */
export const isHostConfig = (cfg: PostgresStoreConfig): cfg is HostConfig => {
  return 'host' in cfg && 'database' in cfg && 'user' in cfg && 'password' in cfg;
};

/**
 * Type guard for Cloud SQL connector config
 */
export const isCloudSqlConfig = (cfg: PostgresStoreConfig): cfg is PostgresBaseConfig & ClientConfig => {
  return 'stream' in cfg || ('password' in cfg && typeof cfg.password === 'function');
};

/**
 * Validate PostgresStore configuration.
 */
export const validateConfig = (name: string, config: PostgresStoreConfig) => {
  if (!config.id || typeof config.id !== 'string' || config.id.trim() === '') {
    throw new Error(`${name}: id must be provided and cannot be empty.`);
  }

  if ('pool' in config && 'writePool' in config) {
    throw new Error(`${name}: provide either pool or writePool, not both.`);
  }

  // Pool config: user provides a pre-configured writer pg.Pool.
  if (isPoolConfig(config) || isWritePoolConfig(config)) {
    return;
  }

  if (isConnectionStringConfig(config)) {
    if (
      !config.connectionString ||
      typeof config.connectionString !== 'string' ||
      config.connectionString.trim() === ''
    ) {
      throw new Error(
        `${name}: connectionString must be provided and cannot be empty. Passing an empty string may cause fallback to local Postgres defaults.`,
      );
    }
  } else if (isCloudSqlConfig(config)) {
    // valid connector config; no-op
  } else if (isHostConfig(config)) {
    const required = ['host', 'database', 'user', 'password'] as const;
    for (const key of required) {
      if (!config[key] || typeof config[key] !== 'string' || config[key].trim() === '') {
        throw new Error(
          `${name}: ${key} must be provided and cannot be empty. Passing an empty string may cause fallback to local Postgres defaults.`,
        );
      }
    }
  } else {
    throw new Error(
      `${name}: invalid config. Provide either {pool}, {connectionString}, {host,port,database,user,password}, or a pg ClientConfig (e.g., Cloud SQL connector with \`stream\`).`,
    );
  }
};
