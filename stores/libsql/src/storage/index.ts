import type { RetentionConfig, StorageDomains } from '@mastra/core/storage';
import { MastraCompositeStore } from '@mastra/core/storage';

import { createClient } from '../shared/create-client';
import { gateIfLocalFile } from '../shared/file-transaction-gate';
import { resetConnectionsAfterBusy } from '../shared/reset-after-busy-client';
import {
  gateSingleConnectionClient,
  isSingleConnectionDatabase,
  markReadsGated,
} from '../shared/single-connection-client';
import { DEFAULT_CONNECTION_TIMEOUT_MS } from './db';
import { isRemoteClient } from './db/client';
import type { SqliteClient as Client } from './db/client';
import { isTransientNetworkError } from './db/utils';
import { AgentsLibSQL } from './domains/agents';
import { BackgroundTasksLibSQL } from './domains/background-tasks';
import { BlobsLibSQL } from './domains/blobs';
import { ChannelsLibSQL } from './domains/channels';
import { DatasetsLibSQL } from './domains/datasets';
import { ExperimentsLibSQL } from './domains/experiments';
import { FavoritesLibSQL } from './domains/favorites';
import { HarnessLibSQL } from './domains/harness';
import { getLibSQLKnowledgeIsolationKey, KnowledgeLibSQL } from './domains/knowledge';
import { MCPClientsLibSQL } from './domains/mcp-clients';
import { MCPServersLibSQL } from './domains/mcp-servers';
import { MemoryLibSQL } from './domains/memory';
import { NotificationsLibSQL } from './domains/notifications';
import { ObservabilityLibSQL } from './domains/observability';
import { PromptBlocksLibSQL } from './domains/prompt-blocks';
import { SchedulesLibSQL } from './domains/schedules';
import { ScorerDefinitionsLibSQL } from './domains/scorer-definitions';
import { ScoresLibSQL } from './domains/scores';
import { SkillsLibSQL } from './domains/skills';
import { ThreadStateLibSQL } from './domains/thread-state';
import { ToolProviderConnectionsLibSQL } from './domains/tool-provider-connections';
import { VaultLibSQL } from './domains/vault';
import { WorkflowDefinitionsLibSQL } from './domains/workflow-definitions';
import { WorkflowsLibSQL } from './domains/workflows';
import { WorkspacesLibSQL } from './domains/workspaces';
import type { KnowledgeOwnerConfig } from './knowledge-owner';
import { acquireKnowledgeOwner } from './knowledge-owner';

export type { KnowledgeOwnerConfig } from './knowledge-owner';

// Export domain classes for direct use with MastraStorage composition
const REMOTE_INIT_CONCURRENCY = 5;
const REMOTE_INIT_MAX_ATTEMPTS = 3;

export {
  AgentsLibSQL,
  BackgroundTasksLibSQL,
  BlobsLibSQL,
  ChannelsLibSQL,
  DatasetsLibSQL,
  ExperimentsLibSQL,
  HarnessLibSQL,
  MCPClientsLibSQL,
  MCPServersLibSQL,
  MemoryLibSQL,
  KnowledgeLibSQL,
  NotificationsLibSQL,
  ObservabilityLibSQL,
  PromptBlocksLibSQL,
  SchedulesLibSQL,
  ScorerDefinitionsLibSQL,
  ScoresLibSQL,
  SkillsLibSQL,
  FavoritesLibSQL,
  ThreadStateLibSQL,
  ToolProviderConnectionsLibSQL,
  VaultLibSQL,
  WorkflowDefinitionsLibSQL,
  WorkflowsLibSQL,
  WorkspacesLibSQL,
};
export type { LibSQLDomainConfig } from './db';
export type {
  SqliteClient,
  SqliteInArgs,
  SqliteInValue,
  SqliteResultSet,
  SqliteStatement,
  SqliteTransaction,
  SqliteTransactionMode,
  SqliteValue,
} from './db/client';
export { LibSQLFactoryStorage, type LibSQLFactoryStorageConfig } from './factory-storage';

export type LibSQLStorageDomain = keyof StorageDomains;

const DEFAULT_LOCAL_CACHE_SIZE = -16000;
const DEFAULT_LOCAL_MMAP_SIZE = 134217728;

export type LibSQLLocalPragmaOptions = {
  /**
   * SQLite PRAGMA cache_size value for local databases.
   * Negative values are interpreted as kibibytes by SQLite.
   * @default -16000
   */
  cacheSize?: number;
  /**
   * SQLite PRAGMA mmap_size value in bytes for local databases.
   * @default 134217728
   */
  mmapSize?: number;
};

/**
 * Base configuration options shared across LibSQL configurations
 */
export type LibSQLBaseConfig = {
  id: string;
  /**
   * Identifies the database this store's Knowledge tables live in. `Mastra` rejects two Knowledge
   * runtimes with the same key. Set it when two stores reach different databases that Mastra
   * cannot tell apart, or the same database through different connection settings.
   */
  storageIsolationKey?: string;
  /**
   * Maximum number of retries for write operations if an SQLITE_BUSY error occurs.
   * @default 5
   */
  maxRetries?: number;
  /**
   * Initial backoff time in milliseconds for retrying write operations on SQLITE_BUSY.
   * The backoff time will double with each retry (exponential backoff).
   * @default 100
   */
  initialBackoffMs?: number;
  /**
   * SQLite `busy_timeout` (in milliseconds) applied to the underlying connection
   * for local (`file:`/`:memory:`) databases. When a write hits a locked
   * database, the driver waits up to this long for the lock to clear instead of
   * failing immediately with `SQLITE_BUSY`. Requires `@libsql/client` >= 0.17.4,
   * which also ensures the timeout survives connections created after
   * `transaction()` (see libsql-client-ts#288/#345).
   *
   * Has no effect for remote (`libsql://`/`https://`) clients or when an existing
   * `client` is supplied.
   * @default 5000
   */
  connectionTimeoutMs?: number;
  /**
   * Overrides local SQLite PRAGMA values used for startup/read performance.
   * Only applies to local file and in-memory databases.
   */
  localPragmas?: LibSQLLocalPragmaOptions;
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
   * const storage = new LibSQLStore({ ...config, disableInit: false });
   * await storage.init(); // Explicitly run migrations
   *
   * // In runtime application:
   * const storage = new LibSQLStore({ ...config, disableInit: true });
   * // No auto-init, tables must already exist
   */
  disableInit?: boolean;
  /**
   * Opt-in, table-granular, age-based retention policies. Declare per-table
   * `maxAge` per domain (e.g. `{ memory: { messages: { maxAge: '30d' } } }`);
   * unset tables are kept forever. Wire `storage.prune()` to your own cron to
   * apply them. See {@link RetentionConfig}.
   */
  retention?: RetentionConfig;
};

export type LibSQLConfig =
  | (LibSQLBaseConfig & {
      url: string;
      authToken?: string;
      /**
       * URL of the remote primary database to sync from, enabling an embedded
       * replica (e.g. 'libsql://your-db.turso.io'). Requires a local `file:` url.
       */
      syncUrl?: string;
      /**
       * Interval in seconds for automatic sync with the remote primary.
       * Only applies when `syncUrl` is set.
       */
      syncInterval?: number;
    })
  | (LibSQLBaseConfig & {
      client: Client;
    });

/**
 * LibSQL/Turso storage adapter for Mastra.
 *
 * Access domain-specific storage via `getStore()`:
 *
 * @example
 * ```typescript
 * const storage = new LibSQLStore({ id: 'my-store', url: 'file:./dev.db' });
 *
 * // Access memory domain
 * const memory = await storage.getStore('memory');
 * await memory?.saveThread({ thread });
 *
 * // Access workflows domain
 * const workflows = await storage.getStore('workflows');
 * await workflows?.persistWorkflowSnapshot({ workflowName, runId, snapshot });
 * ```
 */
export class LibSQLStore extends MastraCompositeStore {
  private releaseOwner?: () => Promise<void>;

  static async openKnowledgeOwner(config: KnowledgeOwnerConfig): Promise<LibSQLStore> {
    const owner = await acquireKnowledgeOwner(config);
    let store: LibSQLStore | undefined;
    try {
      store = new LibSQLStore({ id: config.id, url: owner.url, disableInit: true });
      store.releaseOwner = owner.release;
      await store.pragmasReady;
      const knowledge = await store.getStore('knowledge');
      if (!knowledge?.getCapabilities().pageRecordsV1) throw new Error('Unsupported Knowledge format.');
      await knowledge.init();
      return store;
    } catch (error) {
      if (store) await store.close();
      else await owner.release();
      throw error;
    }
  }

  private client: Client;
  private readonly vaultPrimary?: Client;
  private readonly maxRetries: number;
  private readonly initialBackoffMs: number;
  private readonly connectionTimeoutMs: number;
  private readonly pragmasReady: Promise<void>;
  private readonly isLocalDb: boolean;
  private readonly localPragmas: Required<LibSQLLocalPragmaOptions>;

  stores: StorageDomains;

  constructor(config: LibSQLConfig) {
    if (!config.id || typeof config.id !== 'string' || config.id.trim() === '') {
      throw new Error('LibSQLStore: id must be provided and cannot be empty.');
    }
    super({ id: config.id, name: `LibSQLStore`, disableInit: config.disableInit, retention: config.retention });

    this.maxRetries = config.maxRetries ?? 5;
    this.initialBackoffMs = config.initialBackoffMs ?? 100;
    this.connectionTimeoutMs = config.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS;
    this.localPragmas = {
      cacheSize: config.localPragmas?.cacheSize ?? DEFAULT_LOCAL_CACHE_SIZE,
      mmapSize: config.localPragmas?.mmapSize ?? DEFAULT_LOCAL_MMAP_SIZE,
    };

    if ('url' in config) {
      // Embedded replicas (`file:` url + `syncUrl`) are managed by the libsql
      // sync engine, so local pragma tuning and busy_timeout don't apply.
      this.isLocalDb = (config.url.startsWith('file:') || config.url.includes(':memory:')) && !config.syncUrl;

      const client = createClient({
        url: config.url,
        ...(config.authToken ? { authToken: config.authToken } : {}),
        ...(config.syncUrl ? { syncUrl: config.syncUrl } : {}),
        ...(config.syncInterval !== undefined ? { syncInterval: config.syncInterval } : {}),
        // `busy_timeout` only applies to local sqlite3 connections; remote
        // contention is handled server-side. See libsql-client-ts#288/#345.
        ...(this.isLocalDb ? { timeout: this.connectionTimeoutMs } : {}),
      });
      this.client = isSingleConnectionDatabase(config)
        ? gateSingleConnectionClient(client)
        : this.isLocalDb
          ? gateIfLocalFile(
              resetConnectionsAfterBusy(client, {
                afterReset: () => this.applyLocalPragmas(client),
                maxWaitMs: this.connectionTimeoutMs,
              }),
              config.url,
              { maxWaitMs: this.connectionTimeoutMs },
            )
          : markReadsGated(client);
      this.pragmasReady = this.isLocalDb ? this.applyLocalPragmas() : Promise.resolve();
    } else {
      this.client = config.client;
      this.isLocalDb = false;
      this.pragmasReady = Promise.resolve();
    }

    const domainConfig = {
      client: this.client,
      embeddedReplica: 'url' in config && !!config.syncUrl,
      // In-memory databases and embedded replicas are not shared, and a raw client counts only when it is
      // remote. A wrong `false` only makes senders in other processes forward; a wrong `true` loses signals.
      sharedAcrossProcesses: 'url' in config ? !isSingleConnectionDatabase(config) : isRemoteClient(config.client),
      maxRetries: this.maxRetries,
      initialBackoffMs: this.initialBackoffMs,
    };

    const scores = new ScoresLibSQL(domainConfig);
    const workflows = new WorkflowsLibSQL(domainConfig);
    const workflowDefinitions = new WorkflowDefinitionsLibSQL(domainConfig);
    const memory = new MemoryLibSQL(domainConfig);
    const knowledge = new KnowledgeLibSQL({
      ...domainConfig,
      storageIsolationKey: config.storageIsolationKey ?? getLibSQLKnowledgeIsolationKey(config, this.client),
      databaseUrl: 'url' in config ? (config.syncUrl ?? config.url) : undefined,
    });
    const observability = new ObservabilityLibSQL(domainConfig);
    const agents = new AgentsLibSQL(domainConfig);
    const channels = new ChannelsLibSQL(domainConfig);
    const datasets = new DatasetsLibSQL(domainConfig);
    const experiments = new ExperimentsLibSQL(domainConfig);
    const promptBlocks = new PromptBlocksLibSQL(domainConfig);
    const scorerDefinitions = new ScorerDefinitionsLibSQL(domainConfig);
    const mcpClients = new MCPClientsLibSQL(domainConfig);
    const mcpServers = new MCPServersLibSQL(domainConfig);
    const workspaces = new WorkspacesLibSQL(domainConfig);
    const skills = new SkillsLibSQL(domainConfig);
    const favorites = new FavoritesLibSQL(domainConfig);
    const blobs = new BlobsLibSQL(domainConfig);
    const backgroundTasks = new BackgroundTasksLibSQL(domainConfig);
    const schedules = new SchedulesLibSQL(domainConfig);
    const harness = new HarnessLibSQL(domainConfig);
    const toolProviderConnections = new ToolProviderConnectionsLibSQL(domainConfig);
    const notifications = new NotificationsLibSQL(domainConfig);
    const threadState = new ThreadStateLibSQL(domainConfig);
    // Vault must see revocations without waiting for the next replica sync.
    if ('url' in config && config.syncUrl) {
      this.vaultPrimary = createClient({ url: config.syncUrl, authToken: config.authToken });
    }
    // An injected file client does not expose whether it is a replica.
    const vault =
      'url' in config || isRemoteClient(this.client)
        ? new VaultLibSQL({ client: this.vaultPrimary ?? this.client, embeddedReplica: false })
        : undefined;

    this.stores = {
      scores,
      workflows,
      workflowDefinitions,
      memory,
      knowledge,
      observability,
      agents,
      channels,
      datasets,
      experiments,
      promptBlocks,
      scorerDefinitions,
      mcpClients,
      mcpServers,
      workspaces,
      skills,
      favorites,
      blobs,
      backgroundTasks,
      schedules,
      harness,
      toolProviderConnections,
      notifications,
      threadState,
      ...(vault ? { vault } : {}),
    };
  }

  private async applyLocalPragmas(client: Client = this.client): Promise<void> {
    const pragmas = [
      ['journal_mode=WAL', 'PRAGMA journal_mode=WAL;'],
      // Keep in sync with the connection-level `timeout` passed to createClient
      // so a custom connectionTimeoutMs isn't clobbered back to a hardcoded value.
      [`busy_timeout=${this.connectionTimeoutMs}`, `PRAGMA busy_timeout=${this.connectionTimeoutMs};`],
      ['synchronous=NORMAL', 'PRAGMA synchronous=NORMAL;'],
      ['temp_store=MEMORY', 'PRAGMA temp_store=MEMORY;'],
      [`cache_size=${this.localPragmas.cacheSize}`, `PRAGMA cache_size=${this.localPragmas.cacheSize};`],
      [`mmap_size=${this.localPragmas.mmapSize}`, `PRAGMA mmap_size=${this.localPragmas.mmapSize};`],
    ] as const;

    for (const [label, sql] of pragmas) {
      try {
        await client.execute(sql);
        this.logger.debug(`LibSQLStore: PRAGMA ${label} set.`);
      } catch (err) {
        this.logger.warn(`LibSQLStore: Failed to set PRAGMA ${label}.`, err);
      }
    }
  }

  private getStoresToInit() {
    return Object.entries(this.stores)
      .filter(([name]) => name !== 'knowledge')
      .map(([, store]) => store)
      .filter(Boolean);
  }

  private async initDomainsSequentially(): Promise<boolean> {
    for (const store of this.getStoresToInit()) {
      await store.init();
    }
    return true;
  }

  private async initStoreWithRetry(store: { init(): Promise<void> }): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await store.init();
        return;
      } catch (error) {
        if (attempt >= REMOTE_INIT_MAX_ATTEMPTS || !isTransientNetworkError(error)) {
          throw error;
        }
        const backoff = this.initialBackoffMs * 2 ** (attempt - 1);
        this.logger.warn(
          `LibSQLStore: Transient network error during domain init, retrying in ${backoff}ms (attempt ${attempt}/${REMOTE_INIT_MAX_ATTEMPTS}).`,
          error,
        );
        await new Promise(resolve => setTimeout(resolve, backoff));
      }
    }
  }

  // Remote inits are bounded below the libsql client's default concurrency (20) and
  // retried on transient network failures so one `fetch failed` doesn't fail startup.
  private async initDomainsInParallel(): Promise<boolean> {
    const stores = this.getStoresToInit();
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (!failed && next < stores.length) {
        try {
          await this.initStoreWithRetry(stores[next++]!);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };
    // Wait for in-flight inits to settle so a retried init() never overlaps with them.
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(REMOTE_INIT_CONCURRENCY, stores.length) }, worker),
    );
    const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (rejected) throw rejected.reason;
    return true;
  }

  override async init(): Promise<void> {
    await this.pragmasReady;

    if (!this.isLocalDb) {
      if (this.shouldCacheInit) {
        if (this.hasInitialized) {
          await this.hasInitialized;
          return;
        }

        this.hasInitialized = this.initDomainsInParallel().catch(error => {
          this.hasInitialized = null;
          throw error;
        });
        await this.hasInitialized;
        return;
      }

      await this.initDomainsInParallel();
      return;
    }

    // Cache and coalesce local file DB initialization to avoid duplicate DDL.
    if (this.shouldCacheInit) {
      if (this.hasInitialized) {
        await this.hasInitialized;
        return;
      }

      this.hasInitialized = this.initDomainsSequentially().catch(error => {
        this.hasInitialized = null;
        throw error;
      });
      await this.hasInitialized;
      return;
    }

    await this.initDomainsSequentially();
  }

  /**
   * Closes the underlying libsql client, releasing this store's OS file handles.
   *
   * Safe to call more than once; subsequent calls are no-ops.
   */
  async close(): Promise<void> {
    if (this.vaultPrimary && !this.vaultPrimary.closed) await this.vaultPrimary.close();
    if (!this.client.closed) {
      await this.client.close();
    }
    const release = this.releaseOwner;
    this.releaseOwner = undefined;
    await release?.();
  }
}

export { LibSQLStore as DefaultStorage };
