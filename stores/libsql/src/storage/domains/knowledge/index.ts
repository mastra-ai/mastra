import { resolve } from 'node:path';

import {
  inspectKnowledgePagesSchema,
  legacyKnowledgeTablesToDrop,
  KNOWLEDGE_PAGES_SCHEMA_VERSION,
  KNOWLEDGE_RESETTABLE_TABLE_NAMES,
  KNOWLEDGE_STORAGE_CONTRACT_VERSION,
  KNOWLEDGE_STORAGE_SCHEMA_VERSION,
  TABLE_KNOWLEDGE_PAGES_STATE,
} from '@internal/core/knowledge-compat';
import { coreFeatures } from '@mastra/core/features';
import {
  KnowledgeSchemaResetRequiredError,
  KnowledgeStorage,
  KnowledgeUnsupportedCapabilityError,
} from '@mastra/core/storage';
import type { KnowledgePage, KnowledgePageStore } from '@mastra/core/storage';
import { LibSQLDB, resolveClient } from '../../db';
import type { LibSQLDomainConfig } from '../../db';
import type {
  SqliteClient as Client,
  SqliteInValue as InValue,
  SqliteResultSet as ResultSet,
  SqliteTransaction as Transaction,
} from '../../db/client';
import { withClientWriteLock } from '../../db/write-lock';
import { KNOWLEDGE_IMPORTER_DDL, LibSQLKnowledgeImporters } from './importers';
import {
  KNOWLEDGE_PAGE_DDL,
  KNOWLEDGE_PAGE_TABLES,
  LibSQLKnowledgePages,
  upgradeKnowledgeActivityFeed,
  upgradeKnowledgeLinkItemTargets,
  upgradeKnowledgeNoteRecord,
  upgradeKnowledgePageTimes,
  upgradeKnowledgePinKinds,
} from './pages';
import {
  KNOWLEDGE_SEQUENCE_DDL,
  LIBSQL_KNOWLEDGE_SEQUENCE_TABLES,
  LibSQLKnowledgeSequences,
  upgradeKnowledgeSequenceItemColumns,
  upgradeKnowledgeSequenceItemCount,
} from './sequences';

interface Executor {
  execute(statement: string | { sql: string; args?: InValue[] }): Promise<ResultSet>;
}

function canonicalizeLibSQLUrl(url: string): string | undefined {
  if (url.includes(':memory:')) {
    // Every connection to a shared-cache in-memory URI in this process opens the same database.
    return /[?&]cache=shared(?:&|$)/.test(url) ? 'file::memory:?cache=shared' : undefined;
  }
  if (url.startsWith('file:')) {
    const [path] = url.slice('file:'.length).split('?');
    if (url.startsWith('file://')) {
      const parsed = new URL(url);
      const host = parsed.hostname.toLocaleLowerCase();
      const filePath = host && host !== 'localhost' ? `//${host}${parsed.pathname}` : parsed.pathname;
      return `file:${resolve(decodeURIComponent(filePath))}`;
    }
    return `file:${resolve(decodeURIComponent(path!))}`;
  }

  try {
    const parsed = new URL(url);
    const port = parsed.port || (parsed.protocol === 'libsql:' || parsed.protocol === 'https:' ? '443' : '80');
    return `${parsed.protocol}//${parsed.hostname.toLocaleLowerCase()}:${port}${parsed.pathname}`;
  } catch {
    return url;
  }
}

const unidentifiedClientIsolationKey = {};

export function getLibSQLKnowledgeIsolationKey(
  config: { url?: string; client?: Client; storageIsolationKey?: unknown },
  client?: Client,
): unknown {
  if (config.storageIsolationKey !== undefined) return config.storageIsolationKey;
  if (!config.url) return unidentifiedClientIsolationKey;
  const urlKey = canonicalizeLibSQLUrl(config.url);
  // A private in-memory URL opens a database that only its own client can reach.
  return urlKey ? `libsql:${urlKey}` : (client ?? config.client ?? config);
}

/** Set on the config of a transaction view: the write transaction it runs on. */
const IN_TRANSACTION = Symbol('knowledge transaction');
const transactions = new WeakMap<KnowledgeStorage, Transaction>();

/**
 * The write transaction behind a {@link KnowledgeLibSQL} transaction view, for tables in this
 * package that must commit with the page writes.
 * @internal
 */
export function libsqlKnowledgeTransaction(view: KnowledgeStorage): Transaction {
  const tx = transactions.get(view);
  if (!tx) throw new Error('Not a KnowledgeLibSQL transaction view.');
  return tx;
}

/** Per database client, so a store and its transaction views agree on whether sequence tables exist. */
const provisionedByClient = new WeakMap<object, { sequences: boolean; importerNodeColumns: boolean }>();
function sequenceTables(client: object): { sequences: boolean; importerNodeColumns: boolean } {
  let state = provisionedByClient.get(client);
  if (!state) provisionedByClient.set(client, (state = { sequences: false, importerNodeColumns: false }));
  return state;
}

export class KnowledgeLibSQL extends KnowledgeStorage {
  override get knowledgeLimits() {
    return coreFeatures.has('knowledge-page-limits') ? { pageDepth: 100, linkRefLength: 8192 } : undefined;
  }
  readonly #client: Client;
  readonly #db: LibSQLDB;
  readonly #pages: LibSQLKnowledgePages;
  readonly #inTransaction?: Transaction;
  readonly #importers?: LibSQLKnowledgeImporters;
  readonly #sequences?: LibSQLKnowledgeSequences;
  #savepoints = 0;

  /** The importer tables' DDL, for provisioning them ahead of time when storage init is disabled. */
  static getImportersExportDDL(): string[] {
    return KNOWLEDGE_IMPORTER_DDL.map(statement => `${statement};`);
  }

  override archiveSnapshot<T>(read: (tx: KnowledgeStorage) => Promise<T>) {
    if (this.#inTransaction) throw Error('Archive requires a new transaction');
    return this.transaction(read);
  }
  override async getArchiveMetadata() {
    const prefix = '';
    if (!this.#inTransaction) throw Error('Archive requires a transaction');
    const db = this.#inTransaction;
    const count = `SELECT (SELECT count(*) FROM ${prefix}mastra_knowledge_pages WHERE "deletedAt" IS NOT NULL) + (SELECT count(*) FROM ${prefix}mastra_knowledge_notes WHERE "deletedAt" IS NOT NULL) + (SELECT count(*) FROM ${prefix}mastra_knowledge_sequence_items WHERE "deletedAt" IS NOT NULL AND "pageId" IS NULL) AS n`;
    const children = `SELECT owner, count(*) AS n FROM (
      SELECT "pageId" AS owner FROM ${prefix}mastra_knowledge_notes WHERE "deletedAt" IS NULL
      UNION ALL
      SELECT "sequenceId" AS owner FROM ${prefix}mastra_knowledge_sequence_items WHERE "deletedAt" IS NULL AND "pageId" IS NULL
    ) AS live GROUP BY owner LIMIT 100001`;
    const counts = (await db.execute(children)).rows;
    const query = `SELECT "fromPageId",NULL AS "fromItemId","ref","toPageId","toItemId","count" FROM ${prefix}mastra_knowledge_page_links UNION ALL SELECT "sequenceId","itemId","ref","toPageId","toItemId","count" FROM ${prefix}mastra_knowledge_sequence_item_links LIMIT 100001`;
    const [total] = (await db.execute(count)).rows;
    const rows = (await db.execute(query)).rows;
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
    const table = 'mastra_private_archive_stage';
    return {
      init: async () => {
        await this.#client.execute(
          `CREATE TABLE IF NOT EXISTS ${table} (namespace TEXT NOT NULL, ordinal INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY(namespace,ordinal))`,
        );
      },
      read: async (namespace: string) => {
        if (!this.#inTransaction) throw Error('Archive stage requires a transaction');
        return (
          await this.#inTransaction.execute({
            sql: `SELECT ordinal,entry FROM ${table} WHERE namespace=? ORDER BY ordinal`,
            args: [namespace],
          })
        ).rows.map((row, i) => {
          if (Number(row.ordinal) !== i) throw Error('Broken archive journal');
          return String(row.entry);
        });
      },
      append: async (namespace: string, ordinal: number, entry: string) => {
        if (!this.#inTransaction) throw Error('Archive stage requires a transaction');
        await this.#inTransaction.execute({
          sql: `INSERT INTO ${table}(namespace,ordinal,entry) VALUES(?,?,?)`,
          args: [namespace, ordinal, entry],
        });
      },
    };
  }
  get withdrawals() {
    if (!('createWithdrawalLedger' in this) || typeof this.createWithdrawalLedger !== 'function')
      throw new KnowledgeUnsupportedCapabilityError('withdrawals');
    const db = this.#inTransaction ?? this.#client;
    return this.createWithdrawalLedger({
      init: async () => {
        await this.#transaction(async tx => {
          await tx.execute(
            'CREATE TABLE IF NOT EXISTS mastra_knowledge_withdrawals (kind TEXT NOT NULL, subject TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind,subject,value))',
          );
        });
      },
      ready: async () =>
        (await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mastra_knowledge_withdrawals'"))
          .rows.length > 0,
      lock: async () => {
        if (!this.#inTransaction) throw new Error('Withdrawal requires a transaction');
      },
      values: async (kind: string, key: string) =>
        (
          await db.execute({
            sql: 'SELECT value FROM mastra_knowledge_withdrawals WHERE kind=? AND subject=?',
            args: [kind, key],
          })
        ).rows.map(row => String(row.value)),
      append: async (kind: string, key: string, value: string) => {
        await db.execute({
          sql: 'INSERT INTO mastra_knowledge_withdrawals (kind,subject,value) VALUES (?,?,?) ON CONFLICT DO NOTHING',
          args: [kind, key, value],
        });
      },
    });
  }

  constructor(config: LibSQLDomainConfig & { [IN_TRANSACTION]?: Transaction }) {
    const client = resolveClient(config);
    const storageIsolationKey = config.storageIsolationKey ?? getLibSQLKnowledgeIsolationKey(config, client);
    super({ storageIsolationKey });
    this.#client = client;
    this.#inTransaction = config[IN_TRANSACTION];
    this.#db = new LibSQLDB({
      client: this.#client,
      maxRetries: config.maxRetries,
      initialBackoffMs: config.initialBackoffMs,
      getLogger: () => this.logger,
    });
    this.#pages = new LibSQLKnowledgePages({
      pageDepth: this.knowledgeLimits?.pageDepth,
      read: this.#inTransaction ?? this.#client,
      transaction: operation => this.#transaction(operation),
      placed: (tx, pageId, from, options) =>
        this.#sequences?.pagePlaced(tx, pageId, from, options) ?? Promise.resolve(),
      pagesPlaced: (tx, placements) => this.#sequences?.pagesPlaced(tx, placements) ?? Promise.resolve(false),
      ...(coreFeatures.has('knowledge-sequences')
        ? {
            itemLinks: {
              links: LIBSQL_KNOWLEDGE_SEQUENCE_TABLES.itemLinks,
              items: LIBSQL_KNOWLEDGE_SEQUENCE_TABLES.items,
              sequences: LIBSQL_KNOWLEDGE_SEQUENCE_TABLES.sequences,
            },
          }
        : {}),
    });
    if (coreFeatures.has('knowledge-importers')) {
      const shared = sequenceTables(this.#client);
      this.#importers = new LibSQLKnowledgeImporters({
        read: this.#inTransaction ?? this.#client,
        transaction: operation => this.#transaction(operation),
        // A view's schema changes commit only with the enclosing transaction, so a view reads the
        // shared column flag but never sets it: an outer rollback would leave it claiming columns gone.
        provisioned: this.#inTransaction
          ? {
              get importerNodeColumns() {
                return shared.importerNodeColumns;
              },
              set importerNodeColumns(_value: boolean) {},
            }
          : shared,
      });
    }
    if (coreFeatures.has('knowledge-sequences')) {
      this.#sequences = new LibSQLKnowledgeSequences({
        read: this.#inTransaction ?? this.#client,
        transaction: operation => this.#transaction(operation),
        provisioned: sequenceTables(this.#client),
      });
    }
  }

  /** Same database as the pages: on a transaction view, the view's write transaction. */
  override get sequences(): LibSQLKnowledgeSequences | undefined {
    return this.#sequences;
  }

  /** Same database as the pages: on a transaction view, the view's write transaction. */
  override get importers(): LibSQLKnowledgeImporters | undefined {
    return this.#importers;
  }

  override readIndexRecords(input: Parameters<KnowledgeStorage['readIndexRecords']>[0]) {
    return this.#pages.readIndexRecords(input);
  }
  override listIndexRecords(input: Parameters<KnowledgeStorage['listIndexRecords']>[0]) {
    return this.#pages.listIndexRecords(input);
  }
  override commitIndexRecords(input: Parameters<KnowledgeStorage['commitIndexRecords']>[0]) {
    return this.#pages.commitIndexRecords(input);
  }
  async lockEmbeddingSource() {
    // The storage transaction already serializes writers.
  }

  override getCapabilities() {
    return {
      contractVersion: KNOWLEDGE_STORAGE_CONTRACT_VERSION,
      schemaVersion: KNOWLEDGE_STORAGE_SCHEMA_VERSION,
      supportsIndexRecords: true,
      supportsSchemaInspection: true,
      supportsExplicitReset: true,
      supportsPinKinds: true,
      pageRecordsV1: coreFeatures.has('knowledge-page-records-v1'),
      supportsExpectedParent: true,
      supportsTransactions: true,
      supportsActivityDateRange: true,
      supportsItemSearchOptions: true,
      supportsActivityAscending: true,
      supportsPageRekey: true,
      serializedWriteTransactions: true,
    } as const;
  }

  override async dangerouslyClearAll(): Promise<void> {
    await this.#pages.clearAll(this.#sequences?.clearTables);
  }

  /**
   * Run once after restoring an older copy of the database file, or after moving the app to a copy
   * that was behind (the store can't detect that). Not needed when an embedded replica only lags its
   * primary: it catches up on sync. Oldest-first positions held from
   * before are then refused and readers restart from `since`, instead of skipping the events that
   * reuse the numbers they passed.
   */
  rebaseActivityFeed(): Promise<void> {
    return this.#pages.rebaseActivityFeed();
  }

  // Schema-4 page store: delegates to LibSQLKnowledgePages.
  async #inspectPages(tx: Pick<Executor, 'execute'>) {
    return inspectKnowledgePagesSchema(await this.#pagesSnapshot(tx));
  }

  async #pagesSnapshot(tx: Pick<Executor, 'execute'>) {
    const tables = await tx.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mastra\\_knowledge\\_%' ESCAPE '\\'",
    });
    const tableNames = tables.rows.map(row => String(row.name));
    let schemaVersion: number | undefined;
    if (tableNames.includes(TABLE_KNOWLEDGE_PAGES_STATE)) {
      const state = await tx.execute({
        sql: `SELECT schemaVersion FROM "${TABLE_KNOWLEDGE_PAGES_STATE}" WHERE id = 'knowledge'`,
      });
      if (state.rows[0]) schemaVersion = Number(state.rows[0].schemaVersion);
    }
    return { tableNames, schemaVersion };
  }

  override async inspectSchema() {
    return this.#inspectPages(this.#client);
  }

  override async init(): Promise<void> {
    await this.#transaction(async tx => {
      // Knowledge before schema 4 was experimental and is not migrated: drop its tables, rows included.
      for (const table of legacyKnowledgeTablesToDrop(await this.#pagesSnapshot(tx))) {
        await tx.execute(`DROP TABLE IF EXISTS "${table}"`);
      }
      const inspection = await this.#inspectPages(tx);
      if (inspection.status === 'incompatible-reset-required') throw new KnowledgeSchemaResetRequiredError(inspection);
      for (const statement of KNOWLEDGE_PAGE_DDL) await tx.execute(statement);
      if (this.#sequences) {
        for (const statement of KNOWLEDGE_SEQUENCE_DDL) await tx.execute(statement);
        await upgradeKnowledgeSequenceItemColumns(tx);
        await upgradeKnowledgeSequenceItemCount(tx);
      }
      await upgradeKnowledgeLinkItemTargets(tx, KNOWLEDGE_PAGE_TABLES.links);
      if (this.#sequences) {
        const itemLinks = LIBSQL_KNOWLEDGE_SEQUENCE_TABLES.itemLinks;
        await upgradeKnowledgeLinkItemTargets(tx, itemLinks);
        // The items linking one page itself, in the order a page read lists them.
        await tx.execute(
          `CREATE INDEX IF NOT EXISTS "idx_${itemLinks}_to_page" ON "${itemLinks}" (toPageId, sequenceId, itemId) WHERE toItemId IS NULL`,
        );
      }
      await upgradeKnowledgePinKinds(tx);
      await tx.execute({
        sql: `INSERT OR IGNORE INTO "${TABLE_KNOWLEDGE_PAGES_STATE}" (id, schemaVersion) VALUES ('knowledge', ?)`,
        args: [KNOWLEDGE_PAGES_SCHEMA_VERSION],
      });
      await upgradeKnowledgeActivityFeed(tx);
      await upgradeKnowledgePageTimes(tx);
      await upgradeKnowledgeNoteRecord(tx);
    });
  }

  override async dangerouslyReset(): Promise<void> {
    await withClientWriteLock(this.#client, async () => {
      sequenceTables(this.#client).sequences = false;
      // Pages and importer rows go together, in one batch: no node map outlives its pages.
      const importerStatements = this.#importers ? await LibSQLKnowledgeImporters.resetStatements(this.#client) : [];
      await this.#client.batch(
        [
          ...importerStatements.map(sql => ({ sql, args: [] })),
          ...LibSQLKnowledgeSequences.resetStatements().map(sql => ({ sql, args: [] })),
          ...[...KNOWLEDGE_RESETTABLE_TABLE_NAMES, KNOWLEDGE_PAGE_TABLES.pinAudiences, KNOWLEDGE_PAGE_TABLES.links].map(
            table => ({
              sql: `DROP TABLE IF EXISTS "${table}"`,
              args: [],
            }),
          ),
        ],
        'write',
      );
    });
    await this.init();
  }

  override materializeScope(
    input: Parameters<KnowledgePageStore['materializeScope']>[0],
  ): ReturnType<KnowledgePageStore['materializeScope']> {
    return this.#pages.materializeScope(input);
  }

  override listScopeDeclarations(): ReturnType<KnowledgePageStore['listScopeDeclarations']> {
    return this.#pages.listScopeDeclarations();
  }

  override renameScopeDeclaration(
    input: Parameters<KnowledgePageStore['renameScopeDeclaration']>[0],
  ): ReturnType<KnowledgePageStore['renameScopeDeclaration']> {
    return this.#pages.renameScopeDeclaration(input);
  }

  override getScopesByAddress(
    input: Parameters<KnowledgePageStore['getScopesByAddress']>[0],
  ): ReturnType<KnowledgePageStore['getScopesByAddress']> {
    return this.#pages.getScopesByAddress(input);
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

  override getPages(input: Parameters<KnowledgePageStore['getPages']>[0]): ReturnType<KnowledgePageStore['getPages']> {
    return this.#pages.getPages(input);
  }

  override listPins(input: Parameters<KnowledgePageStore['listPins']>[0]): ReturnType<KnowledgePageStore['listPins']> {
    return this.#pages.listPins(input);
  }

  override transaction<T>(operation: (tx: KnowledgeStorage) => Promise<T>): Promise<T> {
    if (this.#inTransaction) return this.#transaction(() => operation(this));
    return this.#transaction(tx => {
      const view = new KnowledgeLibSQL({
        client: this.#client,
        storageIsolationKey: this.getStorageIsolationKey(),
        [IN_TRANSACTION]: tx,
      });
      transactions.set(view, tx);
      return operation(view);
    });
  }

  async #transaction<T>(operation: (tx: Transaction) => Promise<T>): Promise<T> {
    // In a transaction view, a savepoint: a failed store method undoes only its own writes.
    const open = this.#inTransaction;
    if (open) {
      const name = `knowledge_sp_${++this.#savepoints}`;
      await open.execute(`SAVEPOINT ${name}`);
      try {
        const result = await operation(open);
        await open.execute(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (error) {
        await open.execute(`ROLLBACK TO SAVEPOINT ${name}`);
        throw error;
      }
    }
    return this.#db.executeWriteOperationWithRetry(
      () =>
        withClientWriteLock(this.#client, async () => {
          const tx = await this.#client.transaction('write');
          try {
            const result = await operation(tx);
            await tx.commit();
            return result;
          } catch (error) {
            if (!tx.closed) await tx.rollback();
            throw error;
          }
        }),
      'write knowledge state',
    );
  }
}
