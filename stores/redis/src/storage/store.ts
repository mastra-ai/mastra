import { MastraStorage } from '@mastra/core/storage';
import type { StorageDomains } from '@mastra/core/storage';
import { createClient } from 'redis';

import { StoreMemoryRedis } from './domains/memory';
import { ScoresRedis } from './domains/scores';
import { WorkflowsRedis } from './domains/workflows';
import type { RedisClient, RedisConfig } from './types';
import { isClientConfig, isConnectionStringConfig } from './utils';

/**
 * The clients RedisStore creates keep three node-redis 5 defaults that
 * node-redis 6 changed: maintenance notifications off (6 turns them on with
 * RESP3), a 5 second keep-alive delay (6 uses 30), and no command timeout (6
 * rejects a command still queued after 5 seconds, for example while the
 * client reconnects). A `client` passed in the config keeps its own options.
 */
function createStoreClient(url: string): RedisClient {
  return createClient({
    url,
    maintNotifications: 'disabled',
    socket: { keepAliveInitialDelay: 5000 },
    commandOptions: { timeout: undefined },
  }) as unknown as RedisClient;
}

/**
 * Redis storage adapter for Mastra.
 *
 * Provides storage functionality for direct Redis connections using the official redis package.
 *
 * Access domain-specific storage via `getStore()`:
 *
 * @example
 * ```typescript
 * // Using connection string
 * const storage = new RedisStore({
 *   id: 'my-store',
 *   connectionString: 'redis://localhost:6379',
 * });
 *
 * // Using host/port
 * const storage = new RedisStore({
 *   id: 'my-store',
 *   host: 'localhost',
 *   port: 6379,
 *   password: 'secret',
 * });
 *
 * // Access memory domain
 * const memory = await storage.getStore('memory');
 * await memory?.saveThread({ thread });
 *
 * // Access workflows domain
 * const workflows = await storage.getStore('workflows');
 * await workflows?.persistWorkflowSnapshot({ workflowName, runId, snapshot });
 * ```
 *
 * @example
 * ```typescript
 * // Using a pre-configured client for advanced features
 * import { createClient } from 'redis';
 *
 * const client = createClient({
 *   url: 'redis://localhost:6379',
 *   socket: {
 *     reconnectStrategy: (retries) => Math.min(retries * 50, 2000),
 *   },
 * });
 * await client.connect();
 *
 * const storage = new RedisStore({
 *   id: 'my-store',
 *   client,
 * });
 * ```
 */
export class RedisStore extends MastraStorage {
  private client: RedisClient;
  private shouldManageConnection: boolean;
  public stores: StorageDomains;

  constructor(config: RedisConfig) {
    super({ id: config.id, name: 'Redis', disableInit: config.disableInit });

    const { client, shouldManageConnection } = this.createClient(config);
    this.client = client;
    this.shouldManageConnection = shouldManageConnection;

    this.stores = {
      scores: new ScoresRedis({ client: this.client }),
      workflows: new WorkflowsRedis({ client: this.client }),
      memory: new StoreMemoryRedis({ client: this.client }),
    };
  }

  public override async init(): Promise<void> {
    if (this.shouldManageConnection && !this.client.isOpen) {
      await this.client.connect();
    }
    await super.init();
  }

  public getClient(): RedisClient {
    return this.client;
  }

  public async close(): Promise<void> {
    if (this.shouldManageConnection && this.client.isOpen) {
      await this.client.quit();
    }
  }

  private createClient(config: RedisConfig): { client: RedisClient; shouldManageConnection: boolean } {
    if (isClientConfig(config)) {
      return { client: config.client as RedisClient, shouldManageConnection: false };
    }

    if (isConnectionStringConfig(config)) {
      if (!config.connectionString?.trim()) {
        throw new Error('RedisStore: connectionString is required and cannot be empty.');
      }
      return {
        client: createStoreClient(config.connectionString),
        shouldManageConnection: true,
      };
    }

    if (!config.host?.trim()) {
      throw new Error('RedisStore: host is required and cannot be empty.');
    }

    const url = this.createClientUrl({
      ...config,
      db: config.db ?? 0,
      port: config.port ?? 6379,
    });

    return {
      client: createStoreClient(url),
      shouldManageConnection: true,
    };
  }

  private createClientUrl(config: { host: string; password?: string; port: number; db: number }): string {
    const encodedPassword = config.password ? encodeURIComponent(config.password) : null;

    if (config.password) {
      return `redis://:${encodedPassword}@${config.host}:${config.port || 6379}/${config.db || 0}`;
    }

    return `redis://${config.host}:${config.port || 6379}/${config.db || 0}`;
  }
}
