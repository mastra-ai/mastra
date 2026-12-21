import { createKnowledgePagesCoreLoader, KNOWLEDGE_PAGES_SCHEMA_VERSION } from '@internal/core/knowledge-compat';
import { coreFeatures } from '@mastra/core/features';
import { KnowledgeStorage, KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import type { KnowledgePage, KnowledgePageStore, KnowledgeTransactionOptions } from '@mastra/core/storage';
import { defaults as pgDefaults } from 'pg';

import type { PostgresBaseConfig } from '../../../shared/config';
import { TransactionClient, TransactionDeadlineError, trustedTransactionClient } from '../../client';
import type { TxClient } from '../../client';
import type { DbClient, PgDomainConfig } from '../../db';
import { resolvePgConfig } from '../../db';
import { PgKnowledgeImporters, pgKnowledgeImportersDDL } from './importers';
import {
  admitLegacyLayout,
  knowledgeClient,
  KnowledgeCompatibilityError,
  migrateLinkIndexes,
  verifiedLinkIndexes,
  upgradeInBackground,
} from './link-indexes';
import { PgKnowledgePages, pgKnowledgePagesDDL } from './pages';
import {
  inspectPgKnowledgePagesSchema,
  initPgKnowledgePagesSchema,
  pgKnowledgeStateInsert,
  resetPgKnowledgePagesSchema,
} from './pages-schema';
import { PG_KNOWLEDGE_SEQUENCE_TABLES, PgKnowledgeSequences, pgKnowledgeSequencesDDL } from './sequences';
import { runKnowledgeSetup } from './setup';

const loadKnowledgePagesCore = createKnowledgePagesCoreLoader(coreFeatures, () => import('@mastra/core/storage'));

type KnowledgeConfig = PgDomainConfig &
  Pick<
    PostgresBaseConfig,
    'knowledgeSetupLockTimeoutMs' | 'autoMigrateKnowledgeLinkIndexes' | 'knowledgeLinkIndexBuild'
  >;

type PgKnowledgeIsolationConfig = {
  schemaName?: string;
  client?: DbClient;
  pool?: object;
  connectionString?: string;
  host?: string;
  port?: number | string;
  database?: string;
  user?: string;
};

type PgConnectionField = 'host' | 'port' | 'database' | 'user';

// Mirrors how `pg` resolves each connection field: explicit option, then PG* env var, then pg.defaults.
function pgSetting(config: Partial<Record<PgConnectionField, unknown>>, key: PgConnectionField): string | undefined {
  const value = config[key] || process.env[`PG${key.toUpperCase()}`] || pgDefaults[key];
  return value === undefined || value === null || value === '' ? undefined : String(value);
}

function effectivePgTarget(config: Partial<Record<PgConnectionField, unknown>>): string | undefined {
  const host = pgSetting(config, 'host');
  const database = pgSetting(config, 'database') ?? pgSetting(config, 'user');
  if (!host || !database) return undefined;
  const canonicalHost = host.startsWith('/') ? host : host.toLocaleLowerCase();
  return `${canonicalHost}:${pgSetting(config, 'port') ?? '5432'}/${database}`;
}

function canonicalPgTarget(config: PgKnowledgeIsolationConfig): string | undefined {
  if (config.connectionString) {
    try {
      const parsed = new URL(config.connectionString);
      return effectivePgTarget({
        host: decodeURIComponent(parsed.hostname) || config.host,
        port: parsed.port || config.port,
        database: decodeURIComponent(parsed.pathname.slice(1)) || config.database,
        user: decodeURIComponent(parsed.username) || config.user,
      });
    } catch {
      return config.connectionString;
    }
  }
  return effectivePgTarget(config);
}

function pgSourceConfig(source: object | undefined): PgKnowledgeIsolationConfig | undefined {
  if (!source || !('options' in source)) return undefined;
  return (source as { options?: PgKnowledgeIsolationConfig }).options;
}

function pgClientPool(client: DbClient | undefined): object | undefined {
  if (!client || !('$pool' in client)) return undefined;
  return (client as DbClient & { $pool?: object }).$pool;
}

export function getPgKnowledgeIsolationKey(config: PgKnowledgeIsolationConfig): unknown {
  const schema = config.schemaName ?? 'public';
  const pool = config.pool ?? pgClientPool(config.client);
  const poolConfig = pgSourceConfig(pool);
  const hasOwnTarget = Boolean(config.connectionString || config.host || config.database);
  const target = hasOwnTarget ? canonicalPgTarget(config) : poolConfig ? canonicalPgTarget(poolConfig) : undefined;
  if (target) return `pg:${target}:schema:${schema}`;
  // Without a resolvable target, assume any two such stores may share a database so registration fails closed.
  // Callers that know the stores are distinct can pass storageIsolationKey.
  return `pg:unidentified:schema:${schema}`;
}

/**
 * A `DbClient` over one open transaction, for a {@link KnowledgePG} transaction view. Every query runs
 * on the transaction; `tx` opens a savepoint, so a store method that fails undoes only its own
 * statements and leaves the transaction usable. Savepoints nest, so calls on a view are awaited one
 * at a time, as on a single connection. Its statements are this package's own SQL, so they may
 * reuse the transaction's timeouts; see `TransactionTimeoutOptions`.
 */
class TransactionDbClient implements DbClient {
  readonly #raw: TxClient;
  readonly #tx: TxClient;
  #savepoints = 0;
  #savepointDepth = 0;
  #structureHeld: 'shared' | 'exclusive' | undefined;

  async lockStructure(key: string, exclusive: boolean): Promise<void> {
    if (this.#structureHeld === 'exclusive' || (this.#structureHeld === 'shared' && !exclusive)) return;
    await this.#tx.query(
      `SELECT ${exclusive ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared'}(hashtext($1)::bigint)`,
      [key],
    );
    // Locks acquired within a savepoint can disappear on rollback.
    if (this.#savepointDepth === 0) this.#structureHeld = exclusive ? 'exclusive' : 'shared';
  }

  constructor(tx: TxClient) {
    this.#raw = tx;
    this.#tx = trustedTransactionClient(tx);
  }

  get $pool(): never {
    throw new Error('A Knowledge transaction view has no pool of its own.');
  }

  connect(): never {
    throw new Error('A Knowledge transaction view has no pool of its own.');
  }

  none: DbClient['none'] = (query, values) => this.#tx.none(query, values);
  one: DbClient['one'] = (query, values) => this.#tx.one(query, values);
  oneOrNone: DbClient['oneOrNone'] = (query, values) => this.#tx.oneOrNone(query, values);
  any: DbClient['any'] = (query, values) => this.#tx.any(query, values);
  manyOrNone: DbClient['manyOrNone'] = (query, values) => this.#tx.manyOrNone(query, values);
  many: DbClient['many'] = (query, values) => this.#tx.many(query, values);
  query: DbClient['query'] = (query, values) => this.#tx.query(query, values);

  tx<T>(callback: (t: TxClient) => Promise<T>): Promise<T> {
    const tx = this.#raw;
    if (!(tx instanceof TransactionClient)) {
      return Promise.reject(
        new Error('Knowledge transactions need a client from @mastra/pg (a pool, connection string or PoolAdapter).'),
      );
    }
    return tx.savepoint(`knowledge_sp_${++this.#savepoints}`, async () => {
      this.#savepointDepth++;
      try {
        return await callback(this.#tx);
      } finally {
        this.#savepointDepth--;
      }
    });
  }
}

const transactionClients = new WeakMap<KnowledgeStorage, TxClient>();
const UNWRAP = Symbol.for('mastra.knowledge.unwrap');

/**
 * The transaction behind a {@link KnowledgePG} transaction view, for tables that must commit with
 * the page writes: this package's own, and a host's (an importer host's `admit(tx)` records its
 * claim through it, in the run's start transaction).
 * @experimental
 */
export function pgKnowledgeTransactionClient(view: KnowledgeStorage): TxClient {
  // A `getStorage()` view wraps the adapter's; it answers this key with the view it wraps.
  const tx =
    transactionClients.get(view) ??
    transactionClients.get((view as { [UNWRAP]?: KnowledgeStorage })[UNWRAP] as KnowledgeStorage);
  if (!tx) throw new Error('Not a KnowledgePG transaction view.');
  return tx;
}

type PageStoreMethod = {
  [K in keyof KnowledgePageStore]: KnowledgePageStore[K] extends (...args: never[]) => unknown ? K : never;
}[keyof KnowledgePageStore];

/** @experimental Knowledge APIs are experimental and may change without notice. */
export class KnowledgePG extends KnowledgeStorage {
  static getExportDDL(schemaName?: string): string[] {
    return [
      ...pgKnowledgePagesDDL(schemaName),
      ...pgKnowledgeSequencesDDL(schemaName),
      pgKnowledgeStateInsert(schemaName),
    ].map(statement => `${statement};`);
  }

  readonly #raw: DbClient;
  readonly #setupLockTimeoutMs?: number;
  readonly #client: DbClient;
  readonly #schemaName?: string;
  readonly #pages: PgKnowledgePages;
  readonly #importers?: PgKnowledgeImporters;
  readonly #sequences?: PgKnowledgeSequences;

  /** The importer tables' DDL, for provisioning them ahead of time when storage init is disabled. */
  static getImportersExportDDL(schemaName?: string): string[] {
    return pgKnowledgeImportersDDL(schemaName).map(statement => `${statement};`);
  }

  override async getArchiveMetadata() {
    const prefix = this.#schemaName ? `"${this.#schemaName.replaceAll('"', '""')}".` : '';
    const count = `SELECT (SELECT count(*) FROM ${prefix}mastra_knowledge_pages WHERE "deletedAt" IS NOT NULL) + (SELECT count(*) FROM ${prefix}mastra_knowledge_notes WHERE "deletedAt" IS NOT NULL) + (SELECT count(*) FROM ${prefix}mastra_knowledge_sequence_items WHERE "deletedAt" IS NOT NULL AND "pageId" IS NULL) AS n`;
    const children = `SELECT owner, count(*) AS n FROM (
      SELECT "pageId" AS owner FROM ${prefix}mastra_knowledge_notes WHERE "deletedAt" IS NULL
      UNION ALL
      SELECT "sequenceId" AS owner FROM ${prefix}mastra_knowledge_sequence_items WHERE "deletedAt" IS NULL AND "pageId" IS NULL
    ) AS live GROUP BY owner LIMIT 100001`;
    const counts = await this.#client.manyOrNone<{ owner: string; n: string }>(children);
    const query = `SELECT "fromPageId",NULL AS "fromItemId","ref","toPageId","toItemId","count" FROM ${prefix}mastra_knowledge_page_links UNION ALL SELECT "sequenceId","itemId","ref","toPageId","toItemId","count" FROM ${prefix}mastra_knowledge_sequence_item_links LIMIT 100001`;
    const [total] = await this.#client.manyOrNone<{ n: string }>(count);
    const rows =
      await this.#client.manyOrNone<Awaited<ReturnType<KnowledgeStorage['getArchiveMetadata']>>['links'][number]>(
        query,
      );
    return {
      deleted: Number(total?.n),
      liveChildren: new Map(counts.map(row => [String(row.owner), Number(row.n)])),
      links: rows.map(r => ({
        fromPageId: String(r.fromPageId),
        fromItemId: r.fromItemId == null ? null : String(r.fromItemId),
        ref: String(r.ref),
        toPageId: r.toPageId == null ? null : String(r.toPageId),
        toItemId: r.toItemId == null ? null : String(r.toItemId),
        count: Number(r.count),
      })),
    };
  }
  get archiveStage() {
    const table = 'mastra_archive_private.stage';
    return {
      init: async () => {
        await this.#client.tx(async tx => {
          await tx.query('CREATE SCHEMA IF NOT EXISTS mastra_archive_private');
          await tx.query(
            `CREATE TABLE IF NOT EXISTS ${table} (namespace uuid NOT NULL, ordinal integer NOT NULL, entry text NOT NULL, PRIMARY KEY(namespace,ordinal))`,
          );
        });
      },
      read: async (namespace: string) => {
        if (!transactionClients.has(this)) throw Error('Archive stage requires a transaction');
        return (
          await this.#client.manyOrNone<{ ordinal: number; entry: string }>(
            `SELECT ordinal,entry FROM ${table} WHERE namespace=$1 ORDER BY ordinal FOR UPDATE`,
            [namespace],
          )
        ).map((row, i) => {
          if (row.ordinal !== i) throw Error('Broken archive journal');
          return row.entry;
        });
      },
      append: async (namespace: string, ordinal: number, entry: string) => {
        if (!transactionClients.has(this)) throw Error('Archive stage requires a transaction');
        await this.#client.query(`INSERT INTO ${table}(namespace,ordinal,entry) VALUES($1,$2,$3)`, [
          namespace,
          ordinal,
          entry,
        ]);
      },
    };
  }
  get withdrawals() {
    if (!('createWithdrawalLedger' in this) || typeof this.createWithdrawalLedger !== 'function')
      throw new KnowledgeUnsupportedCapabilityError('withdrawals');
    const table =
      (this.#schemaName ? `"${this.#schemaName.replaceAll('"', '""')}".` : '') + '"mastra_knowledge_withdrawals"';
    const db = this.#client;
    return this.createWithdrawalLedger({
      init: async () => {
        await db.tx(async tx => {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [table]);
          await tx.query(
            `CREATE TABLE IF NOT EXISTS ${table} (kind text NOT NULL, subject text NOT NULL, value text NOT NULL, PRIMARY KEY(kind,subject,value))`,
          );
        });
      },
      ready: async () => (await db.manyOrNone('SELECT 1 WHERE to_regclass($1) IS NOT NULL', [table])).length > 0,
      lock: async () => {
        if (!transactionClients.has(this)) throw new Error('Withdrawal requires a transaction');
        await this.lockStructure();
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [table]);
      },
      values: async (kind: string, key: string) =>
        (
          await db.manyOrNone<{ value: string }>(`SELECT value FROM ${table} WHERE kind=$1 AND subject=$2`, [kind, key])
        ).map(row => row.value),
      append: async (kind: string, key: string, value: string) => {
        await db.query(`INSERT INTO ${table} (kind,subject,value) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [
          kind,
          key,
          value,
        ]);
      },
    });
  }

  readonly #autoMigrate?: boolean;
  readonly #build: KnowledgeConfig['knowledgeLinkIndexBuild'];
  constructor(config: KnowledgeConfig) {
    super({ storageIsolationKey: config.storageIsolationKey ?? getPgKnowledgeIsolationKey(config) });
    const { client: raw, schemaName } = resolvePgConfig(config);
    this.#raw = raw;
    this.#setupLockTimeoutMs = config.knowledgeSetupLockTimeoutMs;
    const client = raw instanceof TransactionDbClient ? raw : knowledgeClient(raw, schemaName);
    this.#client = client;
    this.#schemaName = schemaName;
    this.#build = config.knowledgeLinkIndexBuild;
    this.#autoMigrate = config.autoMigrateKnowledgeLinkIndexes;
    if (coreFeatures.has('knowledge-importers'))
      this.#importers = new PgKnowledgeImporters({ client, schemaName, setupLockTimeoutMs: this.#setupLockTimeoutMs });
    this.#pages = new PgKnowledgePages({
      client,
      schemaName,
      lockStructure:
        client instanceof TransactionDbClient ? (key, exclusive) => client.lockStructure(key, exclusive) : undefined,
      bounds: async () => {
        const core = await loadKnowledgePagesCore();
        return {
          assertKnowledgePageDescriptionWithinBound: core.assertKnowledgePageDescriptionWithinBound,
          assertKnowledgeNoteTextWithinBound: core.assertKnowledgeNoteTextWithinBound,
        };
      },
      placed: (tx, pageId, from, options) =>
        this.#sequences?.pagePlaced(tx, pageId, from, options) ?? Promise.resolve(),
      pagesPlaced: {
        table: tx => this.#sequences?.sequencesTable(tx) ?? Promise.resolve(null),
      },
      ...(coreFeatures.has('knowledge-sequences')
        ? {
            itemLinks: {
              links: PG_KNOWLEDGE_SEQUENCE_TABLES.itemLinks,
              items: PG_KNOWLEDGE_SEQUENCE_TABLES.items,
              sequences: PG_KNOWLEDGE_SEQUENCE_TABLES.sequences,
            },
          }
        : {}),
    });
    if (coreFeatures.has('knowledge-sequences')) {
      this.#sequences = new PgKnowledgeSequences({
        setupLockTimeoutMs: this.#setupLockTimeoutMs,
        client,
        schemaName,
      });
    }
  }

  override readIndexRecords(input: Parameters<KnowledgeStorage['readIndexRecords']>[0]) {
    return this.#pages.readIndexRecords(input);
  }
  override listIndexRecords(input: Parameters<KnowledgeStorage['listIndexRecords']>[0]) {
    return this.#pages.listIndexRecords(input);
  }
  async lockEmbeddingSource(pageId: string, noteId?: string, itemId?: string) {
    await this.#pages.lockEmbeddingSource(pageId, noteId);
    if (itemId) await this.#sequences?.lockEmbeddingItem(pageId, itemId);
  }
  override commitIndexRecords(input: Parameters<KnowledgeStorage['commitIndexRecords']>[0]) {
    return this.#pages.commitIndexRecords(input);
  }
  override getCapabilities() {
    return {
      ...super.getCapabilities(),
      schemaVersion: KNOWLEDGE_PAGES_SCHEMA_VERSION,
      supportsIndexRecords: true,
      supportsSchemaInspection: true,
      supportsExplicitReset: true,
      supportsPinKinds: true,
      pageRecordsV1: coreFeatures.has('knowledge-page-records-v1'),
      supportsExpectedParent: true,
      supportsTransactions: true,
      enforcesTransactionDeadline: true,
      supportsActivityDateRange: true,
      supportsItemSearchOptions: true,
      supportsActivityAscending: true,
      supportsPageRekey: true,
    } as const;
  }

  /** Same client and schema as the pages: on a transaction view, the view's transaction. */
  override get sequences(): PgKnowledgeSequences | undefined {
    return this.#sequences;
  }

  /** Same client and schema as the pages: on a transaction view, the view's transaction. */
  override get importers(): PgKnowledgeImporters | undefined {
    return this.#importers;
  }

  override get knowledgeLimits() {
    return this.#pages.pageDepth === 100 ? { pageDepth: 100, linkRefLength: 8192 } : undefined;
  }
  /** Run outside request handling, after draining legacy clients. Reopen stores after activation. */
  static async migrateKnowledgeLinkIndexes(
    config: PgDomainConfig & Pick<PostgresBaseConfig, 'knowledgeLinkIndexBuild'>,
    options: {
      activate: boolean;
      /** Maximum wait per PostgreSQL lock, in milliseconds. Defaults to 5000. */ lockTimeoutMs?: number;
    },
  ) {
    const { client, schemaName } = resolvePgConfig(config);
    if (!coreFeatures.has('knowledge-page-limits')) throw new KnowledgeCompatibilityError();
    await migrateLinkIndexes(
      client,
      schemaName,
      options.activate,
      options.lockTimeoutMs,
      false,
      config.knowledgeLinkIndexBuild,
    );
  }
  #verification?: Promise<void>;
  override verifyKnowledgeLimits() {
    return this.#checkLimits(this.#autoMigrate === true);
  }
  #checkLimits(migrate: boolean) {
    if (!coreFeatures.has('knowledge-page-limits'))
      return admitLegacyLayout(this.#raw, this.#schemaName, this.#setupLockTimeoutMs, true);
    return (this.#verification ??= this.#verify(migrate).catch(error => {
      this.#verification = undefined;
      throw error;
    }));
  }
  async #verify(migrate: boolean) {
    this.#pages.pageDepth = 10;
    // A caller's transaction keeps its own lock settings; otherwise bound the read-only check like setup DDL.
    const active =
      this.#client instanceof TransactionDbClient
        ? await verifiedLinkIndexes(this.#client, this.#schemaName)
        : await runKnowledgeSetup(this.#client, this.#setupLockTimeoutMs, async tx => {
            await tx.query('SET TRANSACTION READ ONLY');
            return verifiedLinkIndexes(tx, this.#schemaName);
          });
    if (active) {
      if (!coreFeatures.has('knowledge-page-limits'))
        throw new Error('Upgrade Core before using extended Knowledge limits');
      this.#pages.pageDepth = 100;
    } else if (
      active === false &&
      migrate &&
      coreFeatures.has('knowledge-page-limits') &&
      !(this.#client instanceof TransactionDbClient)
    ) {
      // Limits are a snapshot for this handle and its transactions. Only a new open can promote them.
      upgradeInBackground(this.#client, this.#schemaName, this.#build, () =>
        this.logger.warn(
          'Knowledge link upgrade stopped. Reopen to retry or run migrateKnowledgeLinkIndexes for details.',
        ),
      );
    }
  }
  async init(): Promise<void> {
    await admitLegacyLayout(this.#raw, this.#schemaName, this.#setupLockTimeoutMs);
    if (this.#sequences && this.#raw !== this.#client) {
      // Legacy admission requires both layouts. Never commit page tables alone on a failed first attempt.
      const sequences = await runKnowledgeSetup(this.#raw, this.#setupLockTimeoutMs, async tx => {
        const client = new TransactionDbClient(tx);
        await initPgKnowledgePagesSchema(client, this.#schemaName, this.#setupLockTimeoutMs);
        const view = new PgKnowledgeSequences({
          client,
          schemaName: this.#schemaName,
          setupLockTimeoutMs: this.#setupLockTimeoutMs,
        });
        await view.init();
        return view;
      });
      this.#sequences.sharesTablesWith(sequences);
    } else {
      await initPgKnowledgePagesSchema(this.#raw, this.#schemaName, this.#setupLockTimeoutMs);
      await this.#sequences?.init();
    }
    this.#verification = undefined;
    await this.#checkLimits(this.#autoMigrate !== false);
  }

  override async transaction<T>(
    operation: (tx: KnowledgeStorage) => Promise<T>,
    options?: KnowledgeTransactionOptions,
  ): Promise<T> {
    return this.#runTransaction(operation, options);
  }
  override archiveSnapshot<T>(read: (tx: KnowledgeStorage) => Promise<T>, options: KnowledgeTransactionOptions) {
    if (transactionClients.has(this)) throw new Error('Archive requires a new transaction');
    return this.#runTransaction(read, options, 'repeatable read');
  }
  async #runTransaction<T>(
    operation: (tx: KnowledgeStorage) => Promise<T>,
    options?: KnowledgeTransactionOptions,
    isolationLevel?: 'repeatable read',
  ): Promise<T> {
    // A view joins its own transaction through a savepoint, under the outer deadline.
    if (transactionClients.has(this)) return this.#client.tx(() => operation(this));
    try {
      return await this.#client.tx(
        tx => {
          const view = new KnowledgePG({
            client: new TransactionDbClient(tx),
            schemaName: this.#schemaName,
            knowledgeSetupLockTimeoutMs: this.#setupLockTimeoutMs,
            storageIsolationKey: this.getStorageIsolationKey(),
          });
          if (this.#sequences) view.#sequences?.sharesTablesWith(this.#sequences);
          view.#pages.pageDepth = this.#pages.pageDepth;
          transactionClients.set(view, tx);
          return operation(view);
        },
        { deadlineAt: options?.deadlineAt, isolationLevel },
      );
    } catch (error) {
      if (!(error instanceof TransactionDeadlineError)) throw error;
      // Cores from before transaction deadlines have no class for it; they get the pg error.
      const core = (await import('@mastra/core/storage')) as {
        KnowledgeTransactionDeadlineError?: new (o: object) => Error;
      };
      throw core.KnowledgeTransactionDeadlineError
        ? new core.KnowledgeTransactionDeadlineError({ cause: error })
        : error;
    }
  }

  override async inspectSchema() {
    return inspectPgKnowledgePagesSchema(this.#client, this.#schemaName);
  }

  /** Pages and importer rows go together, in one transaction: no node map outlives its pages. */
  override async dangerouslyReset(): Promise<void> {
    await runKnowledgeSetup(this.#client, this.#setupLockTimeoutMs, async tx => {
      const client = new TransactionDbClient(tx);
      if (this.#importers) await new PgKnowledgeImporters({ client, schemaName: this.#schemaName }).clearOnReset();
      const sequences = this.#sequences
        ? new PgKnowledgeSequences({
            client,
            schemaName: this.#schemaName,
            setupLockTimeoutMs: this.#setupLockTimeoutMs,
          }).sharesTablesWith(this.#sequences)
        : undefined;
      await sequences?.dropOnReset();
      await resetPgKnowledgePagesSchema(client, this.#schemaName, this.#setupLockTimeoutMs);
      await sequences?.init();
    });
    this.#verification = undefined;
    await this.verifyKnowledgeLimits();
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#pages.clearAll(this.#sequences?.clearTables);
  }

  /**
   * Run once after any restore that doesn't replay to the end: a logical dump (`pg_dump`/`pg_restore`),
   * a point-in-time recovery, or an older base backup, and after a failover to an asynchronous standby
   * that hadn't received every transaction (the store can't detect that one). Until it runs, logically restored activity
   * stays hidden from oldest-first reads; afterwards, positions handed out before are refused and
   * readers restart from `since`. Not needed after `pg_upgrade` or a physical restore that replays
   * all of the WAL.
   */
  rebaseActivityFeed(): Promise<void> {
    return this.#pages.rebaseActivityFeed();
  }

  override materializeScope(
    input: Parameters<KnowledgePageStore['materializeScope']>[0],
  ): ReturnType<KnowledgePageStore['materializeScope']> {
    return this.#pages.materializeScope(input);
  }

  override getScopesByAddress(
    input: Parameters<KnowledgePageStore['getScopesByAddress']>[0],
  ): ReturnType<KnowledgePageStore['getScopesByAddress']> {
    return this.#pages.getScopesByAddress(input);
  }

  override listScopeDeclarations(): ReturnType<KnowledgePageStore['listScopeDeclarations']> {
    return this.#pages.listScopeDeclarations();
  }

  override renameScopeDeclaration(
    input: Parameters<KnowledgePageStore['renameScopeDeclaration']>[0],
  ): ReturnType<KnowledgePageStore['renameScopeDeclaration']> {
    return this.#pages.renameScopeDeclaration(input);
  }

  override listChildScopes(
    input: Parameters<KnowledgePageStore['listChildScopes']>[0],
  ): ReturnType<KnowledgePageStore['listChildScopes']> {
    return this.#pages.listChildScopes(input);
  }

  override countChildScopes(
    input: Parameters<KnowledgePageStore['countChildScopes']>[0],
  ): ReturnType<KnowledgePageStore['countChildScopes']> {
    return this.#pages.countChildScopes(input);
  }

  override getPages(input: Parameters<KnowledgePageStore['getPages']>[0]): ReturnType<KnowledgePageStore['getPages']> {
    return this.#pages.getPages(input);
  }

  override lockPages(ids: string[]): Promise<{ id: string; version: number }[]> {
    return this.#pages.lockPages(ids);
  }

  override lockSubtree(rootId: string): Promise<string[]> {
    return this.#pages.lockSubtree(rootId);
  }

  override getPage(input: Parameters<KnowledgePageStore['getPage']>[0]): ReturnType<KnowledgePageStore['getPage']> {
    return this.#pages.getPage(input);
  }

  override getPageParents(
    input: Parameters<KnowledgeStorage['getPageParents']>[0],
  ): ReturnType<KnowledgeStorage['getPageParents']> {
    return this.#pages.getPageParents(input);
  }

  override getPageChains(
    input: Parameters<NonNullable<KnowledgeStorage['getPageChains']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['getPageChains']>> {
    return this.#pages.getPageChains(input);
  }

  override getPagesByPaths(
    input: Parameters<NonNullable<KnowledgeStorage['getPagesByPaths']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['getPagesByPaths']>> {
    return this.#pages.getPagesByPaths(input);
  }

  override getPagesAtPaths(
    input: Parameters<NonNullable<KnowledgeStorage['getPagesAtPaths']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['getPagesAtPaths']>> {
    return this.#pages.getPagesAtPaths(input);
  }

  override listPinsByTier(
    input: Parameters<NonNullable<KnowledgeStorage['listPinsByTier']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['listPinsByTier']>> {
    return this.#pages.listPinsByTier(input);
  }

  override getLastChildPositions(
    input: Parameters<NonNullable<KnowledgeStorage['getLastChildPositions']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['getLastChildPositions']>> {
    return this.#pages.getLastChildPositions(input);
  }

  override findPagesByNames(
    input: Parameters<NonNullable<KnowledgeStorage['findPagesByNames']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['findPagesByNames']>> {
    return this.#pages.findPagesByNames(input);
  }

  override getPageSubtrees(
    input: Parameters<NonNullable<KnowledgeStorage['getPageSubtrees']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['getPageSubtrees']>> {
    return this.#pages.getPageSubtrees(input);
  }

  override listNotesByPages(
    input: Parameters<NonNullable<KnowledgeStorage['listNotesByPages']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['listNotesByPages']>> {
    return this.#pages.listNotesByPages(input);
  }

  override applyPageWrites(
    input: Parameters<NonNullable<KnowledgeStorage['applyPageWrites']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['applyPageWrites']>> {
    return this.#pages.applyPageWrites(input);
  }

  override getPageByPath(
    input: Parameters<KnowledgePageStore['getPageByPath']>[0],
  ): ReturnType<KnowledgePageStore['getPageByPath']> {
    return this.#pages.getPageByPath(input);
  }

  override findPagesByName(
    input: Parameters<KnowledgePageStore['findPagesByName']>[0],
  ): ReturnType<KnowledgePageStore['findPagesByName']> {
    return this.#pages.findPagesByName(input);
  }

  override listChildPages(
    input: Parameters<KnowledgePageStore['listChildPages']>[0],
  ): ReturnType<KnowledgePageStore['listChildPages']> {
    return this.#pages.listChildPages(input);
  }

  override listPages(
    input: Parameters<KnowledgePageStore['listPages']>[0],
  ): ReturnType<KnowledgePageStore['listPages']> {
    return this.#pages.listPages(input);
  }

  override createPage(
    input: Parameters<KnowledgePageStore['createPage']>[0],
  ): ReturnType<KnowledgePageStore['createPage']> {
    return this.#pages.createPage(input);
  }

  override updatePage(
    input: Parameters<KnowledgePageStore['updatePage']>[0],
  ): ReturnType<KnowledgePageStore['updatePage']> {
    return this.#pages.updatePage(input);
  }

  override movePage(input: Parameters<KnowledgePageStore['movePage']>[0]): ReturnType<KnowledgePageStore['movePage']> {
    return this.#pages.movePage(input);
  }

  override mergePages(
    input: Parameters<KnowledgePageStore['mergePages']>[0],
  ): ReturnType<KnowledgePageStore['mergePages']> {
    return this.#pages.mergePages(input);
  }

  override lockStructure(): Promise<void> {
    return this.#pages.lockStructure();
  }

  override lockScopeDeletion(input: { address: string; scopeId: string }): Promise<void> {
    return this.#pages.lockScopeDeletion(input);
  }

  override retireScope(input: Parameters<KnowledgePageStore['deletePage']>[0]): Promise<KnowledgePage> {
    return this.#pages.retireScope(input);
  }

  override deletePage(
    input: Parameters<KnowledgePageStore['deletePage']>[0],
  ): ReturnType<KnowledgePageStore['deletePage']> {
    return this.#pages.deletePage(input);
  }

  override getNote(input: Parameters<KnowledgePageStore['getNote']>[0]): ReturnType<KnowledgePageStore['getNote']> {
    return this.#pages.getNote(input);
  }

  override listNotes(
    input: Parameters<KnowledgePageStore['listNotes']>[0],
  ): ReturnType<KnowledgePageStore['listNotes']> {
    return this.#pages.listNotes(input);
  }

  override countChildPages(
    input: Parameters<KnowledgePageStore['countChildPages']>[0],
  ): ReturnType<KnowledgePageStore['countChildPages']> {
    return this.#pages.countChildPages(input);
  }

  override replacePageBodyLinks(
    input: Parameters<KnowledgePageStore['replacePageBodyLinks']>[0],
  ): ReturnType<KnowledgePageStore['replacePageBodyLinks']> {
    return this.#pages.replacePageBodyLinks(input);
  }

  override listPageBodyLinkSources(
    input: Parameters<KnowledgePageStore['listPageBodyLinkSources']>[0],
  ): ReturnType<KnowledgePageStore['listPageBodyLinkSources']> {
    return this.#pages.listPageBodyLinkSources(input);
  }
  override listPageBodyLinkSourcesByRef(
    input: Parameters<NonNullable<KnowledgeStorage['listPageBodyLinkSourcesByRef']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['listPageBodyLinkSourcesByRef']>> {
    return this.#pages.listPageBodyLinkSourcesByRef(input);
  }

  override countPageLinks(
    input: Parameters<KnowledgePageStore['countPageLinks']>[0],
  ): ReturnType<KnowledgePageStore['countPageLinks']> {
    return this.#pages.countPageLinks(input);
  }

  override listPageLinks(
    input: Parameters<KnowledgePageStore['listPageLinks']>[0],
  ): ReturnType<KnowledgePageStore['listPageLinks']> {
    return this.#pages.listPageLinks(input);
  }

  override listItemLinkWindow(
    input: Parameters<KnowledgePageStore['listItemLinkWindow']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinkWindow']> {
    return this.#pages.listItemLinkWindow(input);
  }

  override listItemLinksTo(
    input: Parameters<KnowledgePageStore['listItemLinksTo']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinksTo']> {
    return this.#pages.listItemLinksTo(input);
  }

  override countNotes(
    input: Parameters<KnowledgePageStore['countNotes']>[0],
  ): ReturnType<KnowledgePageStore['countNotes']> {
    return this.#pages.countNotes(input);
  }

  override listNotesMentioning(
    input: Parameters<KnowledgePageStore['listNotesMentioning']>[0],
  ): ReturnType<KnowledgePageStore['listNotesMentioning']> {
    return this.#pages.listNotesMentioning(input);
  }

  override addNote(input: Parameters<KnowledgePageStore['addNote']>[0]): ReturnType<KnowledgePageStore['addNote']> {
    return this.#pages.addNote(input);
  }

  override restampNote(
    input: Parameters<KnowledgePageStore['restampNote']>[0],
  ): ReturnType<KnowledgePageStore['restampNote']> {
    return this.#pages.restampNote(input);
  }

  override removeNote(
    input: Parameters<KnowledgePageStore['removeNote']>[0],
  ): ReturnType<KnowledgePageStore['removeNote']> {
    return this.#pages.removeNote(input);
  }

  override restoreNote(
    input: Parameters<KnowledgePageStore['restoreNote']>[0],
  ): ReturnType<KnowledgePageStore['restoreNote']> {
    return this.#pages.restoreNote(input);
  }

  override searchPages(
    input: Parameters<KnowledgePageStore['searchPages']>[0],
  ): ReturnType<KnowledgePageStore['searchPages']> {
    return this.#pages.searchPages(input);
  }

  override getPageActivityBoundary(input: Parameters<NonNullable<KnowledgeStorage['getPageActivityBoundary']>>[0]) {
    return this.#pages.getPageActivityBoundary(input);
  }

  override listPageActivity(
    input: Parameters<KnowledgePageStore['listPageActivity']>[0],
  ): ReturnType<KnowledgePageStore['listPageActivity']> {
    return this.#pages.listPageActivity(input);
  }

  override addPinAudience(
    input: Parameters<KnowledgePageStore['addPinAudience']>[0],
  ): ReturnType<KnowledgePageStore['addPinAudience']> {
    return this.#pages.addPinAudience(input);
  }

  override removePinAudience(
    input: Parameters<KnowledgePageStore['removePinAudience']>[0],
  ): ReturnType<KnowledgePageStore['removePinAudience']> {
    return this.#pages.removePinAudience(input);
  }

  override listPins(input: Parameters<KnowledgePageStore['listPins']>[0]): ReturnType<KnowledgePageStore['listPins']> {
    return this.#pages.listPins(input);
  }
}
