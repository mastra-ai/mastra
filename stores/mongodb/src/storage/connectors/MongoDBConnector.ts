import { MongoClient } from 'mongodb';
import type { ClientSession, Db, TransactionOptions } from 'mongodb';
import packageJson from '../../../package.json';
import type { DatabaseConfig } from '../types';
import type { ConnectorHandler } from './base';

type MongoDBConnectorOptions =
  | {
      client: MongoClient;
      dbName: string;
      handler: undefined;
    }
  | {
      client: undefined;
      dbName: undefined;
      handler: ConnectorHandler;
    };

export class MongoDBConnector {
  readonly #client?: MongoClient;
  readonly #dbName?: string;
  readonly #handler?: ConnectorHandler;
  #isConnected: boolean;
  #db?: Db;
  #supportsTransactions?: boolean;

  constructor(options: MongoDBConnectorOptions) {
    this.#client = options.client;
    this.#dbName = options.dbName;
    this.#handler = options.handler;
    this.#isConnected = false;
  }

  static fromDatabaseConfig(config: DatabaseConfig): MongoDBConnector {
    if (!config.uri?.trim().length) {
      throw new Error(
        'MongoDBStore: uri must be provided and cannot be empty. Passing an empty string may cause fallback to local MongoDB defaults.',
      );
    }

    if (!config.dbName?.trim().length) {
      throw new Error(
        'MongoDBStore: dbName must be provided and cannot be empty. Passing an empty string may cause fallback to local MongoDB defaults.',
      );
    }

    const client = new MongoClient(config.uri, {
      ...config.options,
      driverInfo: {
        name: 'mastra-storage',
        version: packageJson.version || '0.0.0',
      },
    });
    return new MongoDBConnector({
      client,
      dbName: config.dbName,
      handler: undefined,
    });
  }

  static fromConnectionHandler(handler: ConnectorHandler): MongoDBConnector {
    return new MongoDBConnector({
      client: undefined,
      dbName: undefined,
      handler,
    });
  }

  private async getConnection(): Promise<Db> {
    if (this.#client) {
      if (this.#isConnected && this.#db) {
        return this.#db;
      }
      await this.#client.connect();
      this.#db = this.#client.db(this.#dbName);
      this.#isConnected = true;
      return this.#db;
    }

    throw new Error('MongoDBStore: client cannot be empty. Check your MongoDBConnector configuration.');
  }

  async getCollection(collectionName: string) {
    if (this.#handler) {
      return this.#handler.getCollection(collectionName);
    }
    const db = await this.getConnection();
    return db.collection(collectionName);
  }

  async collectionExists(collectionName: string): Promise<boolean> {
    if (this.#handler) {
      return true;
    }
    const db = await this.getConnection();
    return db.listCollections({ name: collectionName }).hasNext();
  }

  /**
   * The answer of {@link probeTransactions} for the flags core reads synchronously. Until a probe
   * completes, what the connection string says: true when it names a replica set, an SRV record or
   * several hosts, where the driver never uses a standalone server.
   */
  get hasTransactions(): boolean {
    if (this.#supportsTransactions !== undefined) return this.#supportsTransactions;
    if (!this.#client) return false;
    const { replicaSet, srvHost, hosts } = this.#client.options;
    return Boolean(replicaSet || srvHost) || hosts.length > 1;
  }

  /**
   * Whether the deployment supports multi-document transactions (replica set
   * or sharded cluster). Standalone servers and custom connector handlers
   * don't. The answer is cached once a probe completes; a probe that fails
   * rejects and is retried on the next call, so the answer never changes.
   */
  async probeTransactions(): Promise<boolean> {
    if (this.#supportsTransactions !== undefined) {
      return this.#supportsTransactions;
    }
    if (!this.#client) {
      // Custom connector handler: no client to probe; assume no transactions.
      this.#supportsTransactions = false;
      return false;
    }
    const db = await this.getConnection();
    const hello = await db.admin().command({ hello: 1 });
    this.#supportsTransactions = Boolean(hello.setName) || hello.msg === 'isdbgrid';
    return this.#supportsTransactions;
  }

  /**
   * Creates `names` on a deployment with transactions. A transaction that reads a snapshot can't
   * create a collection, and without default indexes nothing else would.
   */
  async createTransactionCollections(names: readonly string[]): Promise<void> {
    if (!(await this.probeTransactions())) return;
    const db = await this.getConnection();
    for (const name of names) {
      try {
        await db.createCollection(name);
      } catch (error) {
        if ((error as { codeName?: unknown }).codeName !== 'NamespaceExists') throw error;
      }
    }
  }

  /**
   * Like {@link probeTransactions}, but a failed probe reads as no
   * transaction support (and is retried on the next call), so a momentary
   * outage degrades writes to non-atomic instead of failing them.
   */
  async supportsTransactions(): Promise<boolean> {
    try {
      return await this.probeTransactions();
    } catch {
      return false;
    }
  }

  /**
   * Runs `fn` inside a transaction when the deployment supports it, passing the
   * session so callers can scope each operation with `{ session }`. On a
   * standalone server (or custom handler) it degrades to running `fn` directly
   * with an undefined session — best-effort sequential, no atomicity.
   */
  async withTransaction<T>(fn: (session?: ClientSession) => Promise<T>): Promise<T> {
    const supported = await this.supportsTransactions();
    if (!supported || !this.#client) {
      return fn(undefined);
    }
    return this.#transact(this.#client, fn);
  }

  /**
   * Runs `fn` inside a transaction, or rejects when the deployment has none or can't be probed.
   * `fn` can run more than once and reads one snapshot of the database. A read does not conflict
   * with a write in MongoDB, so a check on one document that decides a write to another must
   * modify the document it checks.
   */
  async runTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    const supported = await this.probeTransactions();
    if (!supported || !this.#client) {
      throw new Error('MongoDBStore: this operation needs transactions, which need a replica set or sharded cluster.');
    }
    return this.#transact(this.#client, fn, {
      readPreference: 'primary',
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });
  }

  /**
   * {@link runTransaction} for reads of several documents that must agree. It ends by aborting, since
   * even a commit without writes waits for a majority of the replica set.
   */
  async readSnapshot<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    return this.runTransaction(async session => {
      const result = await fn(session);
      await session.abortTransaction();
      return result;
    });
  }

  async #transact<T>(
    client: MongoClient,
    fn: (session: ClientSession) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    const session = client.startSession();
    try {
      let result!: T;
      await session.withTransaction(async () => {
        result = await fn(session);
      }, options);
      return result;
    } finally {
      await session.endSession();
    }
  }

  async close() {
    if (this.#client) {
      await this.#client.close();
      this.#isConnected = false;
      return;
    }

    if (this.#handler) {
      await this.#handler.close();
    }
  }
}
