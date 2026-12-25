import type { ClickHouseClient, ClickHouseClientConfigOptions } from '@clickhouse/client';
import { createClient } from '@clickhouse/client';
import { MastraError, ErrorDomain, ErrorCategory } from '@mastra/core/error';
import { createStorageErrorId, MastraCompositeStore } from '@mastra/core/storage';
import type { TABLE_NAMES, StorageDomains, TABLE_SCHEMAS } from '@mastra/core/storage';
import { addOnClusterToDDL, validateReplicationConfig } from './db/replication';
import type { ClickhouseReplicationConfig } from './db/replication';
import { MemoryStorageClickhouse } from './domains/memory';
import { ObservabilityStorageClickhouse } from './domains/observability';
import { ObservabilityStorageClickhouseVNext } from './domains/observability/v-next';
import type { RetentionConfig, VNextObservabilityOptions } from './domains/observability/v-next';
export {
  applyClickHouseRetention,
  TABLE_DELETION_REQUESTS,
  markDeletionRequestApplied,
  recordDeletionRequest,
} from './domains/observability/v-next';
export type {
  VNextObservabilityConfig,
  VNextObservabilityOptions,
  TraceQueryConfig,
  RetentionConfig,
  DeletionRequestRow,
  RecordDeletionRequestArgs,
} from './domains/observability/v-next';
import { ScoresStorageClickhouse } from './domains/scores';
import { WorkflowsStorageClickhouse } from './domains/workflows';

// Export domain classes for direct use with MastraStorage composition
export {
  MemoryStorageClickhouse,
  ObservabilityStorageClickhouse,
  ObservabilityStorageClickhouseVNext,
  ScoresStorageClickhouse,
  WorkflowsStorageClickhouse,
};
export type { ClickhouseDomainConfig } from './db';
export type { ClickhouseReplicationConfig } from './db/replication';

type IntervalUnit =
  | 'NANOSECOND'
  | 'MICROSECOND'
  | 'MILLISECOND'
  | 'SECOND'
  | 'MINUTE'
  | 'HOUR'
  | 'DAY'
  | 'WEEK'
  | 'MONTH'
  | 'QUARTER'
  | 'YEAR';

type ClickhouseTtlConfig = {
  [TableKey in TABLE_NAMES]?: {
    row?: { interval: number; unit: IntervalUnit; ttlKey?: string };
    columns?: Partial<{
      [ColumnKey in keyof (typeof TABLE_SCHEMAS)[TableKey]]: {
        interval: number;
        unit: IntervalUnit;
        ttlKey?: string;
      };
    }>;
  };
};

/**
 * ClickHouse credentials configuration.
 * Requires url, username, and password, plus supports all other ClickHouseClientConfigOptions.
 */
type ClickhouseCredentialsConfig = Omit<ClickHouseClientConfigOptions, 'url' | 'username' | 'password'> & {
  /** ClickHouse server URL (required) */
  url: string;
  /** ClickHouse username (required) */
  username: string;
  /** ClickHouse password (required) */
  password: string;
};

/**
 * ClickHouse configuration type.
 *
 * Accepts either:
 * - A pre-configured ClickHouse client: `{ id, client, ttl? }`
 * - ClickHouse credentials with optional advanced options: `{ id, url, username, password, ... }`
 *
 * All ClickHouseClientConfigOptions are supported (database, request_timeout,
 * compression, keep_alive, max_open_connections, etc.).
 *
 * @example
 * ```typescript
 * // Simple credentials config
 * const store = new ClickhouseStore({
 *   id: 'my-store',
 *   url: 'http://localhost:8123',
 *   username: 'default',
 *   password: '',
 * });
 *
 * // With advanced options
 * const store = new ClickhouseStore({
 *   id: 'my-store',
 *   url: 'http://localhost:8123',
 *   username: 'default',
 *   password: '',
 *   request_timeout: 60000,
 *   compression: { request: true, response: true },
 *   keep_alive: { enabled: true },
 * });
 * ```
 */
export type ClickhouseConfig = {
  id: string;
  ttl?: ClickhouseTtlConfig;
  /** Per-signal retention periods for the vNext observability schema. */
  retention?: RetentionConfig;
  /**
   * Opt into replicated MergeTree engines for Mastra-owned ClickHouse tables.
   * Set `cluster` to also emit ON CLUSTER for table and materialized-view DDL.
   */
  replication?: ClickhouseReplicationConfig;
  /**
   * Maximum execution time for one advanced trace query. Default 15 seconds.
   * @deprecated Use `ClickhouseStoreVNext` with `observability.traceQuery.timeoutMs` instead.
   */
  traceQueryTimeoutMs?: number;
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
   * const storage = new ClickhouseStore({ ...config, disableInit: false });
   * await storage.init(); // Explicitly run migrations
   *
   * // In runtime application:
   * const storage = new ClickhouseStore({ ...config, disableInit: true });
   * // No auto-init, tables must already exist
   */
  disableInit?: boolean;
} & (
  | {
      /**
       * Pre-configured ClickHouse client.
       * Use this when you need to configure the client before initialization,
       * e.g., to set custom connection settings or interceptors.
       *
       * @example
       * ```typescript
       * import { createClient } from '@clickhouse/client';
       *
       * const client = createClient({
       *   url: 'http://localhost:8123',
       *   username: 'default',
       *   password: '',
       *   // Custom settings
       *   request_timeout: 60000,
       * });
       *
       * const store = new ClickhouseStore({ id: 'my-store', client });
       * ```
       */
      client: ClickHouseClient;
    }
  | ClickhouseCredentialsConfig
);

export type ClickhouseStoreVNextConfig = ClickhouseConfig & {
  observability?: VNextObservabilityOptions;
};

/**
 * Type guard for pre-configured client config
 */
const isClientConfig = (config: ClickhouseConfig): config is ClickhouseConfig & { client: ClickHouseClient } => {
  return 'client' in config;
};

/**
 * ClickHouse storage adapter for Mastra.
 *
 * The `memory` and `workflows` domains are deprecated, see {@link MemoryStorageClickhouse} and
 * {@link WorkflowsStorageClickhouse}. The `observability` and `scores` domains are not.
 *
 * Access domain-specific storage via `getStore()`:
 *
 * @example
 * ```typescript
 * const storage = new ClickhouseStore({ id: 'my-store', url: '...', username: '...', password: '...' });
 *
 * // Access memory domain
 * const memory = await storage.getStore('memory');
 * await memory?.saveThread({ thread });
 *
 * // Access workflows domain
 * const workflows = await storage.getStore('workflows');
 * await workflows?.persistWorkflowSnapshot({ workflowName, runId, snapshot });
 *
 * // Access observability domain
 * const observability = await storage.getStore('observability');
 * await observability?.createSpan(span);
 * ```
 */
export class ClickhouseStore extends MastraCompositeStore {
  protected db: ClickHouseClient;
  protected ttl: ClickhouseConfig['ttl'] = {};
  protected replication?: ClickhouseReplicationConfig;

  stores: StorageDomains;

  constructor(config: ClickhouseConfig) {
    super({ id: config.id, name: 'ClickhouseStore', disableInit: config.disableInit });
    validateReplicationConfig(config.replication);

    // Handle pre-configured client vs creating new connection
    if (isClientConfig(config)) {
      // User provided a pre-configured ClickHouse client
      this.db = config.client;
    } else {
      // Validate URL before creating client
      if (!config.url || typeof config.url !== 'string' || config.url.trim() === '') {
        throw new Error('ClickhouseStore: url is required and cannot be empty.');
      }
      // Validate username and password are strings (can be empty for default user)
      if (typeof config.username !== 'string') {
        throw new Error('ClickhouseStore: username must be a string.');
      }
      if (typeof config.password !== 'string') {
        throw new Error('ClickhouseStore: password must be a string.');
      }

      // Extract Mastra-specific config, pass rest to ClickHouse client
      const {
        id,
        ttl,
        retention: _retention,
        disableInit,
        replication,
        traceQueryTimeoutMs: _traceQueryTimeoutMs,
        clickhouse_settings,
        ...clientOptions
      } = config;

      // Create client with all provided options
      this.db = createClient({
        ...clientOptions,
        clickhouse_settings: {
          ...clickhouse_settings,
          date_time_input_format: 'best_effort',
          date_time_output_format: 'iso', // This is crucial
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });
    }

    this.ttl = config.ttl;
    this.replication = config.replication;

    const domainConfig = { client: this.db, ttl: this.ttl, replication: config.replication };
    const workflows = new WorkflowsStorageClickhouse(domainConfig);
    const scores = new ScoresStorageClickhouse(domainConfig);
    const memory = new MemoryStorageClickhouse(domainConfig);
    const observability = new ObservabilityStorageClickhouse(domainConfig);

    this.stores = {
      workflows,
      scores,
      memory,
      observability,
    };
  }

  async optimizeTable({ tableName }: { tableName: TABLE_NAMES }): Promise<void> {
    try {
      await this.db.command({
        query: addOnClusterToDDL(`OPTIMIZE TABLE ${tableName} FINAL`, this.replication),
      });
    } catch (error: any) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'OPTIMIZE_TABLE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName },
        },
        error,
      );
    }
  }

  async materializeTtl({ tableName }: { tableName: TABLE_NAMES }): Promise<void> {
    try {
      await this.db.command({
        query: addOnClusterToDDL(`ALTER TABLE ${tableName} MATERIALIZE TTL`, this.replication) + ';',
      });
    } catch (error: any) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'MATERIALIZE_TTL', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName },
        },
        error,
      );
    }
  }

  /**
   * Closes the ClickHouse client connection.
   *
   * This will close the ClickHouse client, including pre-configured clients.
   * The store assumes ownership of all clients and manages their lifecycle.
   */
  async close(): Promise<void> {
    try {
      await this.db.close();
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLICKHOUSE', 'CLOSE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }
}

/**
 * ClickHouse storage adapter that uses the vNext observability domain by default.
 *
 * Equivalent to constructing a `ClickhouseStore` and overriding the `observability`
 * domain with `ObservabilityStorageClickhouseVNext` through `MastraCompositeStore`.
 * Use this in new projects to opt into the vNext observability schema without
 * needing to wire the composite manually.
 *
 * Accepts the same configuration as `ClickhouseStore`, plus nested vNext
 * observability options. The underlying ClickHouse client is shared between every
 * domain, including observability.
 *
 * The `memory` and `workflows` domains are deprecated, see {@link MemoryStorageClickhouse} and
 * {@link WorkflowsStorageClickhouse}. The `observability` and `scores` domains are not.
 *
 * @example
 * ```typescript
 * import { Mastra } from '@mastra/core';
 * import { ClickhouseStoreVNext } from '@mastra/clickhouse';
 *
 * export const mastra = new Mastra({
 *   storage: new ClickhouseStoreVNext({
 *     id: 'clickhouse-storage',
 *     url: process.env.CLICKHOUSE_URL!,
 *     username: process.env.CLICKHOUSE_USERNAME!,
 *     password: process.env.CLICKHOUSE_PASSWORD!,
 *   }),
 * });
 * ```
 */
export class ClickhouseStoreVNext extends ClickhouseStore {
  constructor(config: ClickhouseStoreVNextConfig) {
    const { observability: observabilityConfig, ...storeConfig } = config;
    super(storeConfig);

    // Identify as ClickhouseStoreVNext for callers that introspect `name`.
    // The logger created by MastraBase still reflects the parent name.
    this.name = 'ClickhouseStoreVNext';

    // Replace the legacy observability domain set up by ClickhouseStore with the
    // vNext implementation. Both share the same underlying client.
    const observability = new ObservabilityStorageClickhouseVNext({
      client: this.db,
      replication: config.replication,
      retention: observabilityConfig?.retention ?? config.retention,
      traceQuery: observabilityConfig?.traceQuery,
      traceQueryTimeoutMs: config.traceQueryTimeoutMs,
    });

    this.stores = {
      ...this.stores,
      observability,
    };
  }
}
