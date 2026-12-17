import { MastraError, ErrorCategory, ErrorDomain } from '@mastra/core/error';
import { MastraCompositeStore } from '@mastra/core/storage';
import type { StorageDomains, CreateIndexOptions, RetentionConfig } from '@mastra/core/storage';
import { createPool } from 'mysql2/promise';
import type { Pool, PoolOptions } from 'mysql2/promise';

import { AgentsMySQL } from './domains/agents';
import { BackgroundTasksMySQL } from './domains/background-tasks';
import { BlobsMySQL } from './domains/blobs';
import { ChannelsMySQL } from './domains/channels';
import { DatasetsMySQL } from './domains/datasets';
import { ExperimentsMySQL } from './domains/experiments';
import { FavoritesMySQL } from './domains/favorites';
import { KnowledgeMySQL } from './domains/knowledge';
import { MCPClientsMySQL } from './domains/mcp-clients';
import { MCPServersMySQL } from './domains/mcp-servers';
import { MemoryMySQL } from './domains/memory';
import { ObservabilityMySQL } from './domains/observability';
import { StoreOperationsMySQL } from './domains/operations';
import { PromptBlocksMySQL } from './domains/prompt-blocks';
import { SchedulesMySQL } from './domains/schedules';
import { ScorerDefinitionsMySQL } from './domains/scorer-definitions';
import { ScoresMySQL } from './domains/scores';
import { SkillsMySQL } from './domains/skills';
import { ToolProviderConnectionsMySQL } from './domains/tool-provider-connections';
import { WorkflowDefinitionsMySQL } from './domains/workflow-definitions';
import { WorkflowsMySQL } from './domains/workflows';
import { WorkspacesMySQL } from './domains/workspaces';

// Export domain classes for direct use with MastraStorage composition
export {
  AgentsMySQL,
  BackgroundTasksMySQL,
  BlobsMySQL,
  ChannelsMySQL,
  DatasetsMySQL,
  ExperimentsMySQL,
  FavoritesMySQL,
  KnowledgeMySQL,
  MCPClientsMySQL,
  MCPServersMySQL,
  MemoryMySQL,
  ObservabilityMySQL,
  StoreOperationsMySQL,
  PromptBlocksMySQL,
  SchedulesMySQL,
  ScorerDefinitionsMySQL,
  ScoresMySQL,
  SkillsMySQL,
  ToolProviderConnectionsMySQL,
  WorkflowsMySQL,
  WorkflowDefinitionsMySQL,
  WorkspacesMySQL,
};

export type MySQLStoreConfig = (
  | {
      connectionString: string;
      database?: string;
      max?: number;
      ssl?: boolean | Record<string, unknown>;
      /**
       * Lets mysql2 fetch the server's RSA public key over a connection without TLS,
       * which `caching_sha2_password` and `sha256_password` need on a cold auth cache.
       * Prefer `ssl` or `serverPublicKey`: without TLS the key can be swapped in transit.
       */
      allowPublicKeyRetrieval?: boolean;
      /** Trusted PEM-encoded server RSA public key, used instead of fetching it from the server. */
      serverPublicKey?: string;
    }
  | {
      host: string;
      port?: number;
      user: string;
      password?: string;
      database: string;
      ssl?: boolean | Record<string, unknown>;
      /**
       * Lets mysql2 fetch the server's RSA public key over a connection without TLS,
       * which `caching_sha2_password` and `sha256_password` need on a cold auth cache.
       * Prefer `ssl` or `serverPublicKey`: without TLS the key can be swapped in transit.
       */
      allowPublicKeyRetrieval?: boolean;
      /** Trusted PEM-encoded server RSA public key, used instead of fetching it from the server. */
      serverPublicKey?: string;
      max?: number;
      waitForConnections?: boolean;
      queueLimit?: number;
    }
) & {
  skipDefaultIndexes?: boolean;
  indexes?: CreateIndexOptions[];
  retention?: RetentionConfig;
};

function validateConfig(config: MySQLStoreConfig): void {
  if ('connectionString' in config) {
    if (!config.connectionString || typeof config.connectionString !== 'string') {
      throw new Error('MySQLStore: connectionString must be a non-empty string.');
    }
    return;
  }

  const required: Array<keyof typeof config> = ['host', 'user', 'database'];
  for (const key of required) {
    const value = config[key];
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`MySQLStore: ${key} must be provided and cannot be empty.`);
    }
  }

  if ('password' in config && config.password !== undefined) {
    if (typeof config.password !== 'string') {
      throw new Error('MySQLStore: password must be a string if provided.');
    }
  }
}

function createMySQLPool(config: MySQLStoreConfig): { pool: Pool; database?: string } {
  if ('connectionString' in config) {
    const { options } = parseConnectionString(config.connectionString, config);
    return { pool: createPool(options), database: options.database };
  }

  const options: PoolOptions = {
    host: config.host,
    port: config.port ?? 3306,
    user: config.user,
    database: config.database,
    connectionLimit: config.max ?? 10,
    waitForConnections: config.waitForConnections ?? true,
    queueLimit: config.queueLimit ?? 0,
    dateStrings: true,
  };

  if (config.password !== undefined) {
    options.password = config.password;
  }

  if ('ssl' in config && config.ssl) {
    options.ssl = typeof config.ssl === 'boolean' ? {} : (config.ssl as PoolOptions['ssl']);
  }

  if (config.allowPublicKeyRetrieval) {
    options.allowPublicKeyRetrieval = true;
  }
  if (config.serverPublicKey) {
    options.serverPublicKey = config.serverPublicKey;
  }

  return { pool: createPool(options), database: options.database };
}

function parseConnectionString(
  connectionString: string,
  overrides: Extract<MySQLStoreConfig, { connectionString: string }>,
): { options: PoolOptions } {
  const url = new URL(connectionString);

  const databaseFromUrl = url.pathname.replace(/^\//, '') || undefined;

  const base: PoolOptions = {
    host: url.hostname || 'localhost',
    port: url.port ? Number(url.port) : 3306,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: overrides.database ?? databaseFromUrl,
    connectionLimit: overrides.max ?? 10,
    waitForConnections: true,
    queueLimit: 0,
    dateStrings: true,
  };

  if (url.searchParams.has('waitForConnections')) {
    base.waitForConnections = url.searchParams.get('waitForConnections') === 'true';
  }
  if (url.searchParams.has('queueLimit')) {
    const queueLimit = Number(url.searchParams.get('queueLimit'));
    if (!Number.isNaN(queueLimit)) {
      base.queueLimit = queueLimit;
    }
  }
  if (url.searchParams.has('connectionLimit')) {
    const connectionLimit = Number(url.searchParams.get('connectionLimit'));
    if (!Number.isNaN(connectionLimit)) {
      base.connectionLimit = connectionLimit;
    }
  }
  if (url.searchParams.has('dateStrings')) {
    base.dateStrings = url.searchParams.get('dateStrings') === 'true';
  }

  let sslParam: unknown = overrides.ssl ?? url.searchParams.get('ssl') ?? undefined;
  if (sslParam === true) {
    sslParam = {};
  }
  if (typeof sslParam === 'string') {
    const trimmed = sslParam.trim();
    const lowered = trimmed.toLowerCase();
    if (['false', '0', 'off', ''].includes(lowered)) {
      sslParam = undefined;
    } else if (['true', '1', 'on'].includes(lowered)) {
      sslParam = {};
    } else if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        sslParam = JSON.parse(trimmed);
      } catch {
        sslParam = undefined;
      }
    }
  }
  if (sslParam && typeof sslParam === 'object') {
    base.ssl = sslParam as PoolOptions['ssl'];
  }

  if (overrides.allowPublicKeyRetrieval ?? url.searchParams.get('allowPublicKeyRetrieval') === 'true') {
    base.allowPublicKeyRetrieval = true;
  }
  if (overrides.serverPublicKey) {
    base.serverPublicKey = overrides.serverPublicKey;
  }

  return { options: base };
}

export class MySQLStore extends MastraCompositeStore {
  private pool: Pool;
  private operations: StoreOperationsMySQL;

  stores: StorageDomains;

  constructor(config: MySQLStoreConfig & { id?: string; disableInit?: boolean }) {
    super({
      id: config.id ?? 'mysql',
      name: 'MySQLStore',
      disableInit: config.disableInit,
      retention: config.retention,
    });
    validateConfig(config);
    const { pool, database } = createMySQLPool(config);
    this.pool = pool;

    const operations = new StoreOperationsMySQL({ pool: this.pool, database });
    this.operations = operations;

    const memory = new MemoryMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const knowledge = new KnowledgeMySQL({ pool: this.pool, operations });
    const workflows = new WorkflowsMySQL({
      operations,
      pool: this.pool,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const scores = new ScoresMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const observability = new ObservabilityMySQL({
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const agents = new AgentsMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const datasets = new DatasetsMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const experiments = new ExperimentsMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const promptBlocks = new PromptBlocksMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const scorerDefinitions = new ScorerDefinitionsMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const mcpClients = new MCPClientsMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const mcpServers = new MCPServersMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const workspaces = new WorkspacesMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const skills = new SkillsMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const blobs = new BlobsMySQL({ pool: this.pool, operations });
    const backgroundTasks = new BackgroundTasksMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const channels = new ChannelsMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const favorites = new FavoritesMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const schedules = new SchedulesMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const toolProviderConnections = new ToolProviderConnectionsMySQL({
      pool: this.pool,
      operations,
      skipDefaultIndexes: config.skipDefaultIndexes,
      indexes: config.indexes,
    });
    const workflowDefinitions = new WorkflowDefinitionsMySQL({
      pool: this.pool,
      operations,
      database,
    });

    this.stores = {
      memory,
      knowledge,
      workflows,
      scores,
      observability,
      agents,
      datasets,
      experiments,
      promptBlocks,
      scorerDefinitions,
      mcpClients,
      mcpServers,
      workspaces,
      skills,
      blobs,
      backgroundTasks,
      channels,
      favorites,
      schedules,
      toolProviderConnections,
      workflowDefinitions,
    };
  }

  async init(): Promise<void> {
    try {
      const connection = await this.pool.getConnection();
      connection.release();
      // Load the init-scoped catalog snapshot so domain inits answer their
      // existence checks locally instead of probing the server per object.
      // A failed or empty load (no default database) simply leaves today's
      // per-probe behavior in place.
      await this.operations.loadInitSchemaSnapshot();
      await super.init();
    } catch (error) {
      throw new MastraError(
        {
          id: 'MYSQL_STORE_INIT_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    } finally {
      // Init-scoped by design: cleared on every exit path so runtime callers
      // keep querying the live catalog (never a process-global cache).
      this.operations.clearInitSchemaSnapshot();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * All storage domain classes that provide static getExportDDL methods.
 */
const ALL_DOMAINS = [
  MemoryMySQL,
  KnowledgeMySQL,
  ObservabilityMySQL,
  ScoresMySQL,
  ScorerDefinitionsMySQL,
  PromptBlocksMySQL,
  AgentsMySQL,
  WorkflowsMySQL,
  WorkflowDefinitionsMySQL,
  DatasetsMySQL,
  ExperimentsMySQL,
  BackgroundTasksMySQL,
  FavoritesMySQL,
  ChannelsMySQL,
  SchedulesMySQL,
] as const;

/**
 * Exports the Mastra database schema as MySQL DDL statements.
 * Does not require a database connection.
 */
export function exportSchemas(): string {
  const statements: string[] = [];

  for (const Domain of ALL_DOMAINS) {
    statements.push(...Domain.getExportDDL());
  }

  return statements.join('\n');
}
