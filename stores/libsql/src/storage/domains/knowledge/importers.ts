import type {
  KnowledgeImporterBindingRecord,
  KnowledgeImporterFlushRecord,
  KnowledgeImporterNodeRecord,
  KnowledgeImporterPage,
  KnowledgeImporterRefusalRecord,
  KnowledgeImporterRunChangeRecord,
  KnowledgeImporterRunRecord,
  KnowledgeImporterRunStartResult,
  KnowledgeImporterRunStatus,
  KnowledgeImportersStorage,
  KnowledgeImporterWriterGuard,
  KnowledgePageFillQueue,
  KnowledgePageFillRecord,
  KnowledgePageFillState,
} from '@mastra/core/storage';

import type { SqliteInValue as InValue, SqliteResultSet as ResultSet } from '../../db/client';
import {
  bodyHash,
  hasKnowledgePageFills,
  KNOWLEDGE_PAGE_FILLS_DDL,
  LIBSQL_KNOWLEDGE_PAGE_FILLS_TABLE,
  inspectKnowledgePageFills,
  PAGE_FILLS_UNAVAILABLE,
} from './page-fills';

interface Executor {
  execute(statement: string | { sql: string; args?: InValue[] }): Promise<ResultSet>;
}

export const LIBSQL_KNOWLEDGE_IMPORTER_TABLES = {
  bindings: 'mastra_knowledge_importer_bindings',
  nodes: 'mastra_knowledge_importer_nodes',
  nodeLinks: 'mastra_knowledge_importer_node_links',
  state: 'mastra_knowledge_importer_state',
  runs: 'mastra_knowledge_importer_runs',
  flushes: 'mastra_knowledge_importer_flushes',
  changes: 'mastra_knowledge_importer_run_changes',
  refusals: 'mastra_knowledge_importer_refusals',
  guard: 'mastra_knowledge_importer_writer_guard',
} as const;

const T = LIBSQL_KNOWLEDGE_IMPORTER_TABLES;

/**
 * SQLite compares TEXT with BINARY (byte order) unless told otherwise; no column here asks for
 * NOCASE, so source IDs that differ only by case or Unicode form stay distinct.
 */
export const KNOWLEDGE_IMPORTER_DDL = [
  `CREATE TABLE IF NOT EXISTS "${T.bindings}" (
    id TEXT PRIMARY KEY,
    importer TEXT NOT NULL,
    target TEXT NOT NULL,
    anchorPageId TEXT,
    createdAt INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "${T.nodes}" (
    bindingId TEXT NOT NULL REFERENCES "${T.bindings}" (id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL,
    pageId TEXT NOT NULL UNIQUE,
    kind TEXT,
    parentSourceId TEXT,
    aliases TEXT NOT NULL DEFAULT '[]',
    unresolvedLinks TEXT NOT NULL DEFAULT '[]',
    links TEXT NOT NULL DEFAULT '[]',
    linkSection TEXT,
    template TEXT,
    fingerprint TEXT,
    bodyHash TEXT,
    stub INTEGER NOT NULL DEFAULT 0,
    adopted INTEGER NOT NULL DEFAULT 0,
    unsettled INTEGER NOT NULL DEFAULT 0,
    updatedAt INTEGER NOT NULL,
    PRIMARY KEY (bindingId, sourceId)
  )`,
  `CREATE TABLE IF NOT EXISTS "${T.nodeLinks}" (
    bindingId TEXT NOT NULL,
    sourceId TEXT NOT NULL,
    targetSourceId TEXT NOT NULL,
    PRIMARY KEY (bindingId, sourceId, targetSourceId),
    FOREIGN KEY (bindingId, sourceId) REFERENCES "${T.nodes}" (bindingId, sourceId) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_kimp_node_links_target ON "${T.nodeLinks}" (bindingId, targetSourceId, sourceId)`,
  `CREATE TABLE IF NOT EXISTS "${T.state}" (
    bindingId TEXT NOT NULL REFERENCES "${T.bindings}" (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (bindingId, key)
  )`,
  `CREATE TABLE IF NOT EXISTS "${T.runs}" (
    id TEXT PRIMARY KEY,
    bindingId TEXT NOT NULL REFERENCES "${T.bindings}" (id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    status TEXT NOT NULL,
    fireKey TEXT,
    deadlineAt INTEGER,
    cancelRequestedAt INTEGER,
    heartbeatAt INTEGER,
    lastSeq INTEGER NOT NULL DEFAULT 0,
    finish TEXT,
    counts TEXT NOT NULL DEFAULT '{}',
    startedAt INTEGER NOT NULL,
    completedAt INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_kimp_runs_one_running ON "${T.runs}" (bindingId) WHERE status = 'running'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_kimp_runs_fire_key ON "${T.runs}" (bindingId, fireKey) WHERE fireKey IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_kimp_runs_recent ON "${T.runs}" (bindingId, startedAt DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_kimp_nodes_unsettled ON "${T.nodes}" (bindingId, sourceId) WHERE unsettled = 1`,
  `CREATE TABLE IF NOT EXISTS "${T.flushes}" (
    runId TEXT NOT NULL REFERENCES "${T.runs}" (id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    digest TEXT NOT NULL,
    receipt TEXT NOT NULL,
    PRIMARY KEY (runId, generation, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS "${T.refusals}" (
    bindingId TEXT NOT NULL REFERENCES "${T.bindings}" (id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL, externalId TEXT NOT NULL,
    importer TEXT NOT NULL, runId TEXT NOT NULL, reason TEXT NOT NULL, field TEXT,
    firstRefusedAt INTEGER NOT NULL, refusedAt INTEGER NOT NULL,
    PRIMARY KEY (bindingId, sourceId, externalId)
  )`,
  `CREATE TABLE IF NOT EXISTS "${T.changes}" (
    ord INTEGER PRIMARY KEY AUTOINCREMENT,
    runId TEXT NOT NULL REFERENCES "${T.runs}" (id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL,
    pageId TEXT,
    change TEXT NOT NULL,
    title TEXT NOT NULL,
    path TEXT NOT NULL,
    UNIQUE (runId, sourceId)
  )`,
  `CREATE TABLE IF NOT EXISTS "${T.guard}" (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    activePath TEXT NOT NULL,
    generation INTEGER NOT NULL,
    firstWriteAt INTEGER
  )`,
  // The writer guard's one row: the exported DDL has to provision it too, so init can be skipped.
  `INSERT OR IGNORE INTO "${T.guard}" (id, activePath, generation) VALUES (1, 'new', 1)`,
];

type RunStateReason = 'not_found' | 'not_running' | 'generation' | 'stale_guard' | 'seq';
let coreErrors:
  | Promise<{
      KnowledgeImporterBindingConflictError: new (bindingId: string) => Error;
      KnowledgeImporterRunStateError: new (runId: string, reason: RunStateReason) => Error;
    }>
  | undefined;
/** Loaded when first needed, so this adapter keeps loading on cores without `knowledge-importers`. */
const loadCoreErrors = () => (coreErrors ??= import('@mastra/core/storage') as Promise<any>);
const runStateError = async (runId: string, reason: RunStateReason) =>
  new (await loadCoreErrors()).KnowledgeImporterRunStateError(runId, reason);

const isUniqueViolation = (error: unknown) =>
  error instanceof Error &&
  /UNIQUE constraint failed|SQLITE_CONSTRAINT/.test(`${error.message} ${String((error as { code?: unknown }).code)}`);

type Row = Record<string, any>;
const date = (value: unknown) => (value === null || value === undefined ? null : new Date(Number(value)));

const toRun = (row: Row): KnowledgeImporterRunRecord => ({
  id: String(row.id),
  bindingId: String(row.bindingId),
  generation: Number(row.generation),
  status: row.status as KnowledgeImporterRunStatus,
  fireKey: row.fireKey === null ? null : String(row.fireKey),
  deadlineAt: date(row.deadlineAt),
  cancelRequestedAt: date(row.cancelRequestedAt),
  heartbeatAt: date(row.heartbeatAt),
  lastSeq: Number(row.lastSeq),
  finish: row.finish === null ? null : JSON.parse(String(row.finish)),
  counts: JSON.parse(String(row.counts)),
  startedAt: new Date(Number(row.startedAt)),
  completedAt: date(row.completedAt),
});

const toNode = (row: Row): KnowledgeImporterNodeRecord => ({
  bindingId: String(row.bindingId),
  sourceId: String(row.sourceId),
  pageId: String(row.pageId),
  kind: row.kind === null ? null : String(row.kind),
  parentSourceId: row.parentSourceId === null ? null : String(row.parentSourceId),
  aliases: JSON.parse(String(row.aliases)),
  unresolvedLinks: JSON.parse(String(row.unresolvedLinks)),
  links: JSON.parse(String(row.links)),
  linkSection: row.linkSection === null ? null : String(row.linkSection),
  template: row.template == null ? null : String(row.template),
  fingerprint: row.fingerprint == null ? null : String(row.fingerprint),
  bodyHash: row.bodyHash == null ? null : String(row.bodyHash),
  stub: Number(row.stub) === 1,
  adopted: Number(row.adopted) === 1,
  unsettled: Number(row.unsettled) === 1,
  updatedAt: new Date(Number(row.updatedAt)),
});

const toGuard = (row: Row): KnowledgeImporterWriterGuard => ({
  activePath: String(row.activePath),
  generation: Number(row.generation),
  firstWriteAt: date(row.firstWriteAt),
});

const toBinding = (row: Row): KnowledgeImporterBindingRecord => ({
  id: String(row.id),
  importer: String(row.importer),
  target: String(row.target),
  anchorPageId: row.anchorPageId === null || row.anchorPageId === undefined ? null : String(row.anchorPageId),
  createdAt: new Date(Number(row.createdAt)),
});

/** Node columns added after the table first shipped; with init disabled an older table can lack them. */
const OPTIONAL_NODE_COLUMNS = ['template', 'fingerprint', 'bodyHash'] as const;
const FILLS = LIBSQL_KNOWLEDGE_PAGE_FILLS_TABLE;
const PAGES = 'mastra_knowledge_pages';
type OptionalNodeColumn = (typeof OPTIONAL_NODE_COLUMNS)[number];

/**
 * Importer bookkeeping on LibSQL, over the same executor as the page store: on a transaction view
 * the view's write transaction, so these writes commit with the page writes. Writes go through
 * `transaction` (a savepoint inside a view), so a refusal writes nothing. SQLite's write
 * transaction already excludes every other writer, so `lockWriterGuard` only reads the row.
 */
export class LibSQLKnowledgeImporters implements KnowledgeImportersStorage {
  readonly #read: Executor;
  readonly #transaction: <R>(operation: (tx: Executor) => Promise<R>) => Promise<R>;
  /** Shared by every instance on one client: set once the node table has every optional column, which are never dropped. */
  readonly #provisioned: { importerNodeColumns: boolean; pageFills: boolean };
  readonly #inTransaction: boolean;

  readonly #warn?: (message: string) => void;
  constructor(config: {
    warn?: (message: string) => void;
    read: Executor;
    transaction: <R>(operation: (tx: Executor) => Promise<R>) => Promise<R>;
    provisioned?: { importerNodeColumns: boolean; pageFills: boolean };
    /** Whether this client runs inside a transaction, which page fills need. */
    inTransaction?: boolean;
  }) {
    this.#warn = config.warn;
    this.#read = config.read;
    this.#transaction = config.transaction;
    this.#provisioned = config.provisioned ?? { importerNodeColumns: false, pageFills: false };
    this.#inTransaction = !!config.inTransaction;
  }

  /**
   * The optional node columns the node table has. A database provisioned before them and opened with
   * initialization disabled lacks some: its nodes are written without those values.
   */
  async #optionalNodeColumns(tx: Executor): Promise<readonly OptionalNodeColumn[]> {
    if (this.#provisioned.importerNodeColumns) return OPTIONAL_NODE_COLUMNS;
    const columns = await tx.execute(`SELECT name FROM pragma_table_info('${T.nodes}')`);
    const present = OPTIONAL_NODE_COLUMNS.filter(column => columns.rows.some(row => String(row.name) === column));
    if (present.length === OPTIONAL_NODE_COLUMNS.length) this.#provisioned.importerNodeColumns = true;
    return present;
  }

  async init(): Promise<void> {
    await this.#transaction(async tx => {
      for (const statement of KNOWLEDGE_IMPORTER_DDL) await tx.execute(statement);
      const existing = await tx.execute(
        `SELECT 1 FROM sqlite_master WHERE name = '${LIBSQL_KNOWLEDGE_PAGE_FILLS_TABLE}' COLLATE NOCASE`,
      );
      if (existing.rows.length === 0) {
        for (const statement of KNOWLEDGE_PAGE_FILLS_DDL) await tx.execute(statement);
      } else {
        const { missingColumns, missingIndexes } = await inspectKnowledgePageFills(tx);
        const missing = [...missingColumns, ...missingIndexes];
        if (missing.length)
          this.#warn?.(
            `Page fills disabled: ${LIBSQL_KNOWLEDGE_PAGE_FILLS_TABLE} lacks ${missing.join(', ')}. See KnowledgeLibSQL.getPageFillsExportDDL().`,
          );
      }
      // Node tables from before item templates, fingerprints and body hashes.
      const columns = await tx.execute(`SELECT name FROM pragma_table_info('${T.nodes}')`);
      for (const column of OPTIONAL_NODE_COLUMNS) {
        if (!columns.rows.some(row => String(row.name) === column)) {
          await tx.execute(`ALTER TABLE "${T.nodes}" ADD COLUMN ${column} TEXT`);
        }
      }
    });
    // Only once the columns are committed: a rolled-back init must leave the next write checking again.
    this.#provisioned.importerNodeColumns = true;
  }

  /** Tables an older database can lack. */
  static async #optionalTables(read: Executor): Promise<string[]> {
    const found = await read.execute({
      sql: `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)`,
      args: [T.refusals, LIBSQL_KNOWLEDGE_PAGE_FILLS_TABLE],
    });
    const names = found.rows.map(row => String(row.name));
    return (await hasKnowledgePageFills(read))
      ? names
      : names.filter(name => name !== LIBSQL_KNOWLEDGE_PAGE_FILLS_TABLE);
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#transaction(async tx => {
      for (const table of [
        ...(await LibSQLKnowledgeImporters.#optionalTables(tx)),
        T.changes,
        T.flushes,
        T.runs,
        T.state,
        T.nodeLinks,
        T.nodes,
        T.bindings,
      ]) {
        await tx.execute(`DELETE FROM "${table}"`);
      }
      await tx.execute(`UPDATE "${T.guard}" SET activePath = 'new', generation = 1, firstWriteAt = NULL`);
    });
  }

  /**
   * Statements for the Knowledge store's reset batch: empty the importer tables, if they were ever
   * created, and move the generation forward so nothing from before can write. Creates nothing.
   */
  static async resetStatements(read: Executor): Promise<string[]> {
    const provisioned = await read.execute({
      sql: `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`,
      args: [T.guard],
    });
    if (provisioned.rows.length === 0) return [];
    return [
      ...[
        ...(await LibSQLKnowledgeImporters.#optionalTables(read)),
        T.changes,
        T.flushes,
        T.runs,
        T.state,
        T.nodeLinks,
        T.nodes,
        T.bindings,
      ].map(table => `DELETE FROM "${table}"`),
      `UPDATE "${T.guard}" SET generation = generation + 1, firstWriteAt = NULL`,
    ];
  }

  async registerBinding(input: { id: string; importer: string; target: string }) {
    return this.#transaction(async tx => {
      const existing = (await tx.execute({ sql: `SELECT * FROM "${T.bindings}" WHERE id = ?`, args: [input.id] }))
        .rows[0];
      if (existing) {
        const binding = toBinding(existing);
        if (binding.importer !== input.importer || binding.target !== input.target) {
          throw new (await loadCoreErrors()).KnowledgeImporterBindingConflictError(input.id);
        }
        return { status: 'unchanged' as const, binding };
      }
      const createdAt = Date.now();
      await tx.execute({
        sql: `INSERT INTO "${T.bindings}" (id, importer, target, createdAt) VALUES (?, ?, ?, ?)`,
        args: [input.id, input.importer, input.target, createdAt],
      });
      return { status: 'created' as const, binding: { ...input, anchorPageId: null, createdAt: new Date(createdAt) } };
    });
  }
  async getBinding(id: string, options?: { checkRefusals?: boolean }) {
    const check = options?.checkRefusals
      ? `, EXISTS (SELECT 1 FROM "${T.refusals}" WHERE bindingId = ?1) AS hasRefusals`
      : '';
    const row = (await this.#read.execute({ sql: `SELECT *${check} FROM "${T.bindings}" WHERE id = ?1`, args: [id] }))
      .rows[0];
    if (!row) return null;
    return check ? { ...toBinding(row), hasRefusals: Number(row.hasRefusals) !== 0 } : toBinding(row);
  }
  async setBindingAnchor(input: { bindingId: string; expected: string | null; pageId: string | null }) {
    return this.#transaction(async tx => {
      const result = await tx.execute({
        sql: `UPDATE "${T.bindings}" SET anchorPageId = ? WHERE id = ? AND anchorPageId IS ?`,
        args: [input.pageId, input.bindingId, input.expected],
      });
      return result.rowsAffected === 1;
    });
  }
  async listBindings() {
    return (await this.#read.execute(`SELECT * FROM "${T.bindings}" ORDER BY id`)).rows.map(toBinding);
  }
  async retireBinding(id: string) {
    const runs = `SELECT id FROM "${T.runs}" WHERE bindingId = ?`;
    await this.#transaction(async tx => {
      for (const sql of [
        `DELETE FROM "${T.refusals}" WHERE bindingId = ?`,
        `DELETE FROM "${T.changes}" WHERE runId IN (${runs})`,
        `DELETE FROM "${T.flushes}" WHERE runId IN (${runs})`,
        `DELETE FROM "${T.runs}" WHERE bindingId = ?`,
        `DELETE FROM "${T.state}" WHERE bindingId = ?`,
        `DELETE FROM "${T.nodeLinks}" WHERE bindingId = ?`,
        `DELETE FROM "${T.nodes}" WHERE bindingId = ?`,
        `DELETE FROM "${T.bindings}" WHERE id = ?`,
      ]) {
        await tx.execute({ sql, args: [id] });
      }
      if (await this.#hasPageFills(tx))
        await tx.execute({ sql: `DELETE FROM "${FILLS}" WHERE owner = 'core' AND bindingId = ?`, args: [id] });
    });
  }

  /**
   * Whether this database has the page fills table. Once there it stays, and is looked up until then:
   * another process can add it at any time.
   */
  async #hasPageFills(tx: Executor): Promise<boolean> {
    if (this.#provisioned.pageFills) return true;
    const found = await hasKnowledgePageFills(tx);
    if (found) this.#provisioned.pageFills = true;
    return found;
  }

  async textSaved(tx: Executor, pageIds: string[]): Promise<void> {
    if (!(await this.#hasPageFills(tx))) return;
    await tx.execute({
      sql: `UPDATE "${FILLS}" SET state = 'edited' WHERE pageId IN (SELECT value FROM json_each(?)) AND state = 'waiting'`,
      args: [JSON.stringify(pageIds)],
    });
  }
  async pagesDeleted(tx: Executor, pageIds: string[]): Promise<void> {
    if (!(await this.#hasPageFills(tx))) return;
    await tx.execute({
      sql: `DELETE FROM "${FILLS}" WHERE pageId IN (SELECT value FROM json_each(?))`,
      args: [JSON.stringify(pageIds)],
    });
  }

  async declarePageFills(input: KnowledgePageFillQueue & { pages: KnowledgePageFillRecord[] }): Promise<void> {
    if (!this.#inTransaction) throw new Error('declarePageFills must run inside a transaction');
    const { owner, bindingId, pages } = input;
    if (!pages.length) return;
    await this.#transaction(async tx => {
      if (!(await this.#hasPageFills(tx))) throw new Error(PAGE_FILLS_UNAVAILABLE);
      const bodies = await this.#liveBodies(
        tx,
        pages.map(page => page.pageId),
      );
      const missing = pages.find(page => !bodies.has(page.pageId));
      if (missing) throw new Error(`Knowledge page ${missing.pageId} not found`);
      // A version without this table can delete a waiting page and leave its row.
      await tx.execute({
        sql: `DELETE FROM "${FILLS}" WHERE owner = ? AND bindingId = ? AND state = 'waiting'
                AND sourceId IN (SELECT value FROM json_each(?))
                AND pageId NOT IN (SELECT id FROM "${PAGES}" WHERE id = pageId AND deletedAt IS NULL)`,
        args: [owner, bindingId, JSON.stringify(pages.map(page => page.sourceId))],
      });
      await tx.execute({
        sql: `INSERT INTO "${FILLS}" (pageId, owner, bindingId, sourceId, token, bodyHash, state)
              SELECT value ->> '$[0]', ?, ?, value ->> '$[1]', value ->> '$[2]', value ->> '$[3]', 'waiting' FROM json_each(?)`,
        args: [
          owner,
          bindingId,
          JSON.stringify(
            pages.map(page => [page.pageId, page.sourceId, page.token, bodyHash(bodies.get(page.pageId))]),
          ),
        ],
      });
    });
  }

  async lockPageFills(
    input: Parameters<NonNullable<KnowledgeImportersStorage['lockPageFills']>>[0],
  ): Promise<KnowledgePageFillState[]> {
    if (!this.#inTransaction) throw new Error('lockPageFills must run inside a transaction');
    if (!input.pages.length) return [];
    // A write transaction keeps every other writer out, so reading is enough.
    return this.#transaction(async tx => {
      if (!(await this.#hasPageFills(tx))) throw new Error(PAGE_FILLS_UNAVAILABLE);
      const pageIds = input.pages.map(page => page.pageId);
      const bodies = await this.#liveBodies(tx, pageIds);
      const { rows } = await tx.execute({
        sql: `SELECT pageId, token, state, bodyHash FROM "${FILLS}"
              WHERE pageId IN (SELECT value FROM json_each(?)) AND owner = ? AND bindingId = ?`,
        args: [JSON.stringify(pageIds), input.owner, input.bindingId],
      });
      const waits = new Map(rows.map(row => [String(row.pageId), row]));
      return input.pages.map(({ pageId, token }) => {
        const row = waits.get(pageId);
        if (!row || row.token !== token || !bodies.has(pageId)) return 'stale';
        if (row.state === 'edited') return 'edited';
        // The hash catches a save by a version that doesn't know this table.
        return row.state === 'waiting'
          ? row.bodyHash === bodyHash(bodies.get(pageId))
            ? 'waiting'
            : 'edited'
          : 'stale';
      });
    });
  }

  /** The text of the live pages among `pageIds`. */
  async #liveBodies(tx: Executor, pageIds: string[]): Promise<Map<string, unknown>> {
    const { rows } = await tx.execute({
      sql: `SELECT id, body FROM "${PAGES}" WHERE id IN (SELECT value FROM json_each(?)) AND deletedAt IS NULL`,
      args: [JSON.stringify(pageIds)],
    });
    return new Map(rows.map(row => [String(row.id), row.body]));
  }

  async hasPageFills(): Promise<boolean> {
    return this.#hasPageFills(this.#read);
  }

  async dropPageFills(pageIds: string[]): Promise<void> {
    if (pageIds.length) await this.#transaction(tx => this.pagesDeleted(tx, pageIds));
  }

  async takeEditedPageFills(input: KnowledgePageFillQueue): Promise<number> {
    return this.#transaction(async tx => {
      if (!(await this.#hasPageFills(tx))) return 0;
      const { rows } = await tx.execute({
        sql: `DELETE FROM "${FILLS}" WHERE owner = ? AND bindingId = ? AND state = 'edited' RETURNING pageId`,
        args: [input.owner, input.bindingId],
      });
      return rows.length;
    });
  }

  async listPageFills(
    input: KnowledgePageFillQueue & { after?: string; limit?: number },
  ): Promise<KnowledgeImporterPage<KnowledgePageFillRecord>> {
    if (!(await this.#hasPageFills(this.#read))) throw new Error(PAGE_FILLS_UNAVAILABLE);
    const limit = input.limit ?? 500;
    const { rows } = await this.#read.execute({
      sql: `SELECT f.pageId, f.sourceId, f.token FROM "${FILLS}" f JOIN "${PAGES}" p ON p.id = f.pageId AND p.deletedAt IS NULL
            WHERE f.owner = ? AND f.bindingId = ? AND f.state = 'waiting' ${input.after === undefined ? '' : 'AND f.sourceId > ?'}
            ORDER BY f.sourceId LIMIT ?`,
      args: [input.owner, input.bindingId, ...(input.after === undefined ? [] : [input.after]), limit + 1],
    });
    const items = rows
      .slice(0, limit)
      .map(row => ({ pageId: String(row.pageId), sourceId: String(row.sourceId), token: String(row.token) }));
    return { items, next: rows.length > limit ? items[items.length - 1]!.sourceId : null };
  }

  async startRun(input: {
    bindingId: string;
    runId: string;
    generation: number;
    fireKey?: string;
    deadlineAt?: Date;
  }): Promise<KnowledgeImporterRunStartResult> {
    return this.#transaction(async tx => {
      if (input.fireKey) {
        const fired = (
          await tx.execute({
            sql: `SELECT * FROM "${T.runs}" WHERE bindingId = ? AND fireKey = ?`,
            args: [input.bindingId, input.fireKey],
          })
        ).rows[0];
        if (fired) return { status: 'duplicate' as const, run: toRun(fired) };
      }
      const running = (
        await tx.execute({
          sql: `SELECT 1 FROM "${T.runs}" WHERE bindingId = ? AND status = 'running'`,
          args: [input.bindingId],
        })
      ).rows[0];
      const now = Date.now();
      await tx.execute({
        sql: `INSERT INTO "${T.runs}" (id, bindingId, generation, status, fireKey, deadlineAt, startedAt, completedAt)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          input.runId,
          input.bindingId,
          input.generation,
          running ? 'skipped' : 'running',
          input.fireKey ?? null,
          input.deadlineAt ? input.deadlineAt.getTime() : null,
          now,
          running ? now : null,
        ],
      });
      const row = (await tx.execute({ sql: `SELECT * FROM "${T.runs}" WHERE id = ?`, args: [input.runId] })).rows[0]!;
      return { status: running ? ('skipped' as const) : ('started' as const), run: toRun(row) };
    });
  }
  async getRun(runId: string) {
    const row = (await this.#read.execute({ sql: `SELECT * FROM "${T.runs}" WHERE id = ?`, args: [runId] })).rows[0];
    return row ? toRun(row) : null;
  }
  async listRuns(bindingId: string, options: { limit?: number } = {}) {
    const rows = await this.#read.execute({
      sql: `SELECT * FROM "${T.runs}" WHERE bindingId = ? ORDER BY startedAt DESC, id LIMIT ?`,
      args: [bindingId, options.limit ?? 50],
    });
    return rows.rows.map(toRun);
  }
  async requestCancel(runId: string) {
    return this.#transaction(async tx => {
      await tx.execute({
        sql: `UPDATE "${T.runs}" SET cancelRequestedAt = COALESCE(cancelRequestedAt, ?) WHERE id = ? AND status = 'running'`,
        args: [Date.now(), runId],
      });
      const row = (
        await tx.execute({ sql: `SELECT * FROM "${T.runs}" WHERE id = ? AND status = 'running'`, args: [runId] })
      ).rows[0];
      return row ? toRun(row) : null;
    });
  }

  async heartbeat(runId: string) {
    return this.#transaction(async tx => {
      await tx.execute({
        sql: `UPDATE "${T.runs}" SET heartbeatAt = ? WHERE id = ? AND status = 'running'`,
        args: [Date.now(), runId],
      });
      const row = (
        await tx.execute({ sql: `SELECT * FROM "${T.runs}" WHERE id = ? AND status = 'running'`, args: [runId] })
      ).rows[0];
      return row ? toRun(row) : null;
    });
  }
  /** Run timestamps are written with this process's clock (`Date.now()`), so leases compare against it too. */
  async now() {
    return new Date();
  }
  async abandonRun(input: { runId: string; finish: unknown; status?: 'failed' | 'canceled' }) {
    return this.#transaction(async tx => {
      const result = await tx.execute({
        sql: `UPDATE "${T.runs}" SET status = ?, finish = ?, completedAt = ? WHERE id = ? AND status = 'running'`,
        args: [input.status ?? 'failed', JSON.stringify(input.finish), Date.now(), input.runId],
      });
      if (result.rowsAffected !== 1) return null;
      const row = (await tx.execute({ sql: `SELECT * FROM "${T.runs}" WHERE id = ?`, args: [input.runId] })).rows[0];
      return row ? toRun(row) : null;
    });
  }
  /** SQLite has one writer: inside a write transaction the row is already held until commit. */
  async lockRun(runId: string) {
    return this.#transaction(async tx => {
      const row = (await tx.execute({ sql: `SELECT * FROM "${T.runs}" WHERE id = ?`, args: [runId] })).rows[0];
      return row ? toRun(row) : null;
    });
  }

  async #activeRun(tx: Executor, runId: string, generation: number): Promise<KnowledgeImporterRunRecord> {
    const row = (await tx.execute({ sql: `SELECT * FROM "${T.runs}" WHERE id = ?`, args: [runId] })).rows[0];
    if (!row) throw await runStateError(runId, 'not_found');
    const run = toRun(row);
    if (run.status !== 'running') throw await runStateError(runId, 'not_running');
    if (run.generation !== generation) throw await runStateError(runId, 'generation');
    const guard = toGuard((await tx.execute(`SELECT * FROM "${T.guard}" WHERE id = 1`)).rows[0]!);
    if (guard.generation !== generation) throw await runStateError(runId, 'stale_guard');
    return run;
  }

  async getFlush(runId: string, generation: number, seq: number) {
    const row = (
      await this.#read.execute({
        sql: `SELECT * FROM "${T.flushes}" WHERE runId = ? AND generation = ? AND seq = ?`,
        args: [runId, generation, seq],
      })
    ).rows[0];
    return row
      ? {
          runId: String(row.runId),
          generation: Number(row.generation),
          seq: Number(row.seq),
          digest: String(row.digest),
          receipt: JSON.parse(String(row.receipt)),
        }
      : null;
  }
  async recordFlush(input: KnowledgeImporterFlushRecord & { counts: Record<string, number> }) {
    await this.#transaction(async tx => {
      const run = await this.#activeRun(tx, input.runId, input.generation);
      if (run.lastSeq !== input.seq - 1) throw await runStateError(input.runId, 'seq');
      await tx.execute({
        sql: `INSERT INTO "${T.flushes}" (runId, generation, seq, digest, receipt) VALUES (?, ?, ?, ?, ?)`,
        args: [input.runId, input.generation, input.seq, input.digest, JSON.stringify(input.receipt)],
      });
      const counts = { ...run.counts };
      for (const [name, value] of Object.entries(input.counts)) counts[name] = (counts[name] ?? 0) + value;
      await tx.execute({
        sql: `UPDATE "${T.runs}" SET lastSeq = ?, counts = ? WHERE id = ?`,
        args: [input.seq, JSON.stringify(counts), input.runId],
      });
    });
  }
  async finishRun(input: {
    runId: string;
    generation: number;
    lastSeq: number;
    status: Exclude<KnowledgeImporterRunStatus, 'running' | 'skipped'>;
    finish: unknown;
  }) {
    return this.#transaction(async tx => {
      const run = await this.#activeRun(tx, input.runId, input.generation);
      if (run.lastSeq !== input.lastSeq) throw await runStateError(input.runId, 'seq');
      await tx.execute({
        sql: `UPDATE "${T.runs}" SET status = ?, finish = ?, completedAt = ? WHERE id = ?`,
        args: [input.status, JSON.stringify(input.finish), Date.now(), input.runId],
      });
      return toRun((await tx.execute({ sql: `SELECT * FROM "${T.runs}" WHERE id = ?`, args: [input.runId] })).rows[0]!);
    });
  }

  async getNode(bindingId: string, sourceId: string) {
    const row = (
      await this.#read.execute({
        sql: `SELECT * FROM "${T.nodes}" WHERE bindingId = ? AND sourceId = ?`,
        args: [bindingId, sourceId],
      })
    ).rows[0];
    return row ? toNode(row) : null;
  }
  async getNodes(bindingId: string, sourceIds: string[]) {
    if (sourceIds.length === 0) return [];
    const rows = (
      await this.#read.execute({
        sql: `SELECT * FROM "${T.nodes}" WHERE bindingId = ? AND sourceId IN (SELECT value FROM json_each(?))`,
        args: [bindingId, JSON.stringify([...new Set(sourceIds)])],
      })
    ).rows;
    return rows.map(toNode);
  }
  async getNodeByPage(pageId: string) {
    const row = (await this.#read.execute({ sql: `SELECT * FROM "${T.nodes}" WHERE pageId = ?`, args: [pageId] }))
      .rows[0];
    return row ? toNode(row) : null;
  }
  async getNodesByPages(pageIds: string[]) {
    if (pageIds.length === 0) return [];
    const rows = (
      await this.#read.execute({
        sql: `SELECT * FROM "${T.nodes}" WHERE pageId IN (SELECT value FROM json_each(?))`,
        args: [JSON.stringify([...new Set(pageIds)])],
      })
    ).rows;
    return rows.map(toNode);
  }
  async saveNode(node: Omit<KnowledgeImporterNodeRecord, 'updatedAt'>) {
    try {
      await this.#transaction(async tx => {
        const optional = await this.#optionalNodeColumns(tx);
        await tx.execute({
          sql: `INSERT INTO "${T.nodes}" (bindingId, sourceId, pageId, kind, parentSourceId, aliases, unresolvedLinks, links, linkSection, stub, adopted, unsettled, ${optional.map(c => `${c}, `).join('')}updatedAt)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${optional.map(() => '?, ').join('')}?)
                ON CONFLICT (bindingId, sourceId) DO UPDATE SET
                  pageId = excluded.pageId, kind = excluded.kind, parentSourceId = excluded.parentSourceId,
                  aliases = excluded.aliases, unresolvedLinks = excluded.unresolvedLinks, links = excluded.links,
                  linkSection = excluded.linkSection, stub = excluded.stub, adopted = excluded.adopted,
                  unsettled = excluded.unsettled, ${optional.map(c => `${c} = excluded.${c}, `).join('')}
                  updatedAt = excluded.updatedAt`,
          args: [
            node.bindingId,
            node.sourceId,
            node.pageId,
            node.kind,
            node.parentSourceId,
            JSON.stringify(node.aliases),
            JSON.stringify(node.unresolvedLinks),
            JSON.stringify(node.links),
            node.linkSection,
            node.stub ? 1 : 0,
            node.adopted ? 1 : 0,
            node.unsettled ? 1 : 0,
            ...optional.map(column => node[column] ?? null),
            Date.now(),
          ],
        });
        await tx.execute({
          sql: `DELETE FROM "${T.nodeLinks}" WHERE bindingId = ? AND sourceId = ?`,
          args: [node.bindingId, node.sourceId],
        });
        for (const target of new Set(node.links.map(link => link.sourceId))) {
          await tx.execute({
            sql: `INSERT INTO "${T.nodeLinks}" (bindingId, sourceId, targetSourceId) VALUES (?, ?, ?)`,
            args: [node.bindingId, node.sourceId, target],
          });
        }
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new Error(`Knowledge page ${node.pageId} is already mapped to another imported node`, { cause: error });
      }
      throw error;
    }
  }
  async writeNodes(input: {
    deletes: { bindingId: string; sourceId: string }[];
    saves: Omit<KnowledgeImporterNodeRecord, 'updatedAt'>[];
  }) {
    // A key saved twice keeps its last record, as saving one by one would.
    const saves = [...new Map(input.saves.map(node => [`${node.bindingId}\u0000${node.sourceId}`, node])).values()];
    if (!input.deletes.length && !saves.length) return;
    const keys = (list: { bindingId: string; sourceId: string }[]) =>
      JSON.stringify(list.map(k => [k.bindingId, k.sourceId]));
    const inKeys = `(bindingId, sourceId) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`;
    try {
      await this.#transaction(async tx => {
        // Saved keys are deleted too, so a page one of them frees is free for the others' inserts: the
        // unique page check runs row by row, and only the final mapping must hold. The insert still
        // upserts, as the PG writer must for a concurrent batch saving the same key. Unlike PG, no second
        // link-row delete is needed: the writer serializes, so no other transaction can commit a link row
        // for these keys between the delete and the insert.
        const all = keys([...input.deletes, ...saves]);
        await tx.execute({ sql: `DELETE FROM "${T.nodeLinks}" WHERE ${inKeys}`, args: [all] });
        await tx.execute({ sql: `DELETE FROM "${T.nodes}" WHERE ${inKeys}`, args: [all] });
        if (!saves.length) return;
        const optional = await this.#optionalNodeColumns(tx);
        await tx.execute({
          sql: `INSERT INTO "${T.nodes}" (bindingId, sourceId, pageId, kind, parentSourceId, aliases, unresolvedLinks, links, linkSection, stub, adopted, unsettled, ${optional.map(c => `${c}, `).join('')}updatedAt)
                SELECT json_extract(value, '$.b'), json_extract(value, '$.s'), json_extract(value, '$.page'), json_extract(value, '$.kind'),
                  json_extract(value, '$.parent'), json_extract(value, '$.aliases'), json_extract(value, '$.unresolved'), json_extract(value, '$.links'),
                  json_extract(value, '$.section'), json_extract(value, '$.stub'), json_extract(value, '$.adopted'), json_extract(value, '$.unsettled'),
                  ${optional.map(c => `json_extract(value, '$.${c}'), `).join('')}?
                FROM json_each(?) WHERE true
                ON CONFLICT (bindingId, sourceId) DO UPDATE SET
                  pageId = excluded.pageId, kind = excluded.kind, parentSourceId = excluded.parentSourceId,
                  aliases = excluded.aliases, unresolvedLinks = excluded.unresolvedLinks, links = excluded.links,
                  linkSection = excluded.linkSection, stub = excluded.stub, adopted = excluded.adopted,
                  unsettled = excluded.unsettled, ${optional.map(c => `${c} = excluded.${c}, `).join('')}
                  updatedAt = excluded.updatedAt`,
          args: [
            Date.now(),
            JSON.stringify(
              saves.map(node => ({
                b: node.bindingId,
                s: node.sourceId,
                page: node.pageId,
                kind: node.kind,
                parent: node.parentSourceId,
                aliases: JSON.stringify(node.aliases),
                unresolved: JSON.stringify(node.unresolvedLinks),
                links: JSON.stringify(node.links),
                section: node.linkSection,
                stub: node.stub ? 1 : 0,
                adopted: node.adopted ? 1 : 0,
                unsettled: node.unsettled ? 1 : 0,
                template: node.template ?? null,
                fingerprint: node.fingerprint ?? null,
                bodyHash: node.bodyHash ?? null,
              })),
            ),
          ],
        });
        const targets = saves.flatMap(n =>
          [...new Set(n.links.map(link => link.sourceId))].map(t => [n.bindingId, n.sourceId, t]),
        );
        if (targets.length) {
          await tx.execute({
            sql: `INSERT INTO "${T.nodeLinks}" (bindingId, sourceId, targetSourceId) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?)`,
            args: [JSON.stringify(targets)],
          });
        }
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new Error('Knowledge page writes map a page to two imported nodes', { cause: error });
      }
      throw error;
    }
  }
  async deleteNode(bindingId: string, sourceId: string) {
    await this.#transaction(async tx => {
      await tx.execute({
        sql: `DELETE FROM "${T.nodeLinks}" WHERE bindingId = ? AND sourceId = ?`,
        args: [bindingId, sourceId],
      });
      await tx.execute({
        sql: `DELETE FROM "${T.nodes}" WHERE bindingId = ? AND sourceId = ?`,
        args: [bindingId, sourceId],
      });
    });
  }
  async listNodes(
    bindingId: string,
    options: { after?: string; limit?: number; unsettled?: boolean } = {},
  ): Promise<KnowledgeImporterPage<KnowledgeImporterNodeRecord>> {
    const limit = options.limit ?? 500;
    const rows = (
      await this.#read.execute({
        sql: `SELECT * FROM "${T.nodes}" WHERE bindingId = ? AND (? IS NULL OR sourceId > ?) AND (? = 0 OR unsettled = 1)
              ORDER BY sourceId LIMIT ?`,
        args: [bindingId, options.after ?? null, options.after ?? null, options.unsettled ? 1 : 0, limit + 1],
      })
    ).rows;
    const items = rows.slice(0, limit).map(toNode);
    return { items, next: rows.length > limit ? items[items.length - 1]!.sourceId : null };
  }
  async listLinkingNodes(
    bindingId: string,
    targetSourceIds: string[],
    options: { after?: string; limit?: number } = {},
  ): Promise<KnowledgeImporterPage<string>> {
    const limit = options.limit ?? 500;
    const rows = (
      await this.#read.execute({
        sql: `SELECT DISTINCT sourceId FROM "${T.nodeLinks}"
              WHERE bindingId = ? AND targetSourceId IN (SELECT value FROM json_each(?)) AND (? IS NULL OR sourceId > ?)
              ORDER BY sourceId LIMIT ?`,
        args: [bindingId, JSON.stringify(targetSourceIds), options.after ?? null, options.after ?? null, limit + 1],
      })
    ).rows;
    const items = rows.slice(0, limit).map(row => String(row.sourceId));
    return { items, next: rows.length > limit ? items[items.length - 1]! : null };
  }
  async markLinkingNodesUnsettled(bindingId: string, targetSourceIds: string[]) {
    await this.#transaction(tx =>
      tx.execute({
        sql: `UPDATE "${T.nodes}" SET unsettled = 1
              WHERE bindingId = ? AND unsettled = 0 AND sourceId IN (
                SELECT sourceId FROM "${T.nodeLinks}" WHERE bindingId = ? AND targetSourceId IN (SELECT value FROM json_each(?))
              )`,
        args: [bindingId, bindingId, JSON.stringify(targetSourceIds)],
      }),
    );
  }
  async findNodeByAlias(bindingId: string, alias: string) {
    const row = (
      await this.#read.execute({
        sql: `SELECT n.* FROM "${T.nodes}" n WHERE n.bindingId = ?
              AND EXISTS (SELECT 1 FROM json_each(n.aliases) WHERE json_each.value = ?) ORDER BY n.sourceId LIMIT 1`,
        args: [bindingId, alias],
      })
    ).rows[0];
    return row ? toNode(row) : null;
  }

  async getState(bindingId: string) {
    const out: Record<string, string> = {};
    const rows = await this.#read.execute({
      sql: `SELECT key, value FROM "${T.state}" WHERE bindingId = ?`,
      args: [bindingId],
    });
    for (const row of rows.rows) {
      Object.defineProperty(out, String(row.key), {
        value: String(row.value),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  async setState(bindingId: string, state: Record<string, string>) {
    const keys = Object.keys(state);
    if (keys.length === 0) return;
    await this.#transaction(async tx => {
      for (const name of keys) {
        await tx.execute({
          sql: `INSERT INTO "${T.state}" (bindingId, key, value) VALUES (?, ?, ?)
                ON CONFLICT (bindingId, key) DO UPDATE SET value = excluded.value`,
          args: [bindingId, name, state[name]!],
        });
      }
    });
  }

  async recordRunChange(change: KnowledgeImporterRunChangeRecord) {
    await this.#transaction(tx =>
      tx.execute({
        sql: `INSERT INTO "${T.changes}" (runId, sourceId, pageId, change, title, path) VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT (runId, sourceId) DO UPDATE SET
                pageId = excluded.pageId, change = excluded.change, title = excluded.title, path = excluded.path`,
        args: [change.runId, change.sourceId, change.pageId, change.change, change.title, change.path],
      }),
    );
  }
  async recordRunChanges(changes: KnowledgeImporterRunChangeRecord[]) {
    // A key recorded twice keeps its first place and its last record, as recording one by one would.
    const rows = [...new Map(changes.map(change => [`${change.runId}\u0000${change.sourceId}`, change])).values()];
    if (!rows.length) return;
    await this.#transaction(async tx => {
      // 6 parameters a row, well under SQLite's 32,766.
      for (let at = 0; at < rows.length; at += 500) {
        const chunk = rows.slice(at, at + 500);
        await tx.execute({
          sql: `INSERT INTO "${T.changes}" (runId, sourceId, pageId, change, title, path) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}
                ON CONFLICT (runId, sourceId) DO UPDATE SET
                  pageId = excluded.pageId, change = excluded.change, title = excluded.title, path = excluded.path`,
          args: chunk.flatMap(row => [row.runId, row.sourceId, row.pageId, row.change, row.title, row.path]),
        });
      }
    });
  }
  async recordRefusals(input: Parameters<NonNullable<KnowledgeImportersStorage['recordRefusals']>>[0]) {
    const { bindingId, importer, runId, refused, accepted } = input;
    if (!refused.length && !accepted.length) return;
    const key = (r: { sourceId: string; externalId: string | null }) =>
      JSON.stringify([r.sourceId, r.externalId ?? '']);
    const open = new Map(refused.map(r => [key(r), r]));
    const landed = accepted.filter(r => !open.has(key(r)));
    const now = Date.now();
    await this.#transaction(async tx => {
      if (landed.length)
        await tx.execute({
          sql: `DELETE FROM "${T.refusals}" WHERE bindingId=? AND (sourceId,externalId) IN
        (SELECT json_extract(value,'$.sourceId'),coalesce(json_extract(value,'$.externalId'),'') FROM json_each(?))
        AND (externalId <> '' OR field IS NOT 'sequence' OR sourceId IN (SELECT value FROM json_each(?)))`,
          args: [
            bindingId,
            JSON.stringify(landed),
            JSON.stringify(landed.filter(r => r.declared || r.removed).map(r => r.sourceId)),
          ],
        });
      if (open.size)
        await tx.execute({
          sql: `INSERT INTO "${T.refusals}" (bindingId,sourceId,externalId,importer,runId,reason,field,firstRefusedAt,refusedAt)
        SELECT ?,json_extract(value,'$.sourceId'),coalesce(json_extract(value,'$.externalId'),''),?,?,json_extract(value,'$.reason'),json_extract(value,'$.field'),?,? FROM json_each(?) WHERE true
        ON CONFLICT(bindingId,sourceId,externalId) DO UPDATE SET runId=excluded.runId, reason=excluded.reason,
          field=CASE WHEN "${T.refusals}".field='sequence' THEN 'sequence' ELSE excluded.field END, refusedAt=excluded.refusedAt`,
          args: [bindingId, importer, runId, now, now, JSON.stringify([...open.values()])],
        });
    });
  }

  async listRefusals(
    bindingId: string,
    options: Parameters<NonNullable<KnowledgeImportersStorage['listRefusals']>>[1] = {},
  ): Promise<KnowledgeImporterPage<KnowledgeImporterRefusalRecord>> {
    const limit = options.limit ?? 100;
    const after = options.after === undefined ? null : JSON.parse(options.after);
    const rows = (
      await this.#read.execute({
        sql: `SELECT * FROM "${T.refusals}" WHERE bindingId=? AND (? IS NULL OR (sourceId,externalId)>(?,?)) AND (? IS NULL OR runId=?) AND (? IS NULL OR reason=?) ORDER BY sourceId,externalId LIMIT ?`,
        args: [
          bindingId,
          after?.[0] ?? null,
          after?.[0] ?? null,
          after?.[1] ?? null,
          options.runId ?? null,
          options.runId ?? null,
          options.reason ?? null,
          options.reason ?? null,
          limit + 1,
        ],
      })
    ).rows;
    const items = rows.slice(0, limit).map(row => ({
      bindingId,
      sourceId: String(row.sourceId),
      externalId: String(row.externalId) || null,
      importer: String(row.importer),
      runId: String(row.runId),
      reason: row.reason as KnowledgeImporterRefusalRecord['reason'],
      field: row.field === null ? null : String(row.field),
      firstRefusedAt: new Date(Number(row.firstRefusedAt)),
      refusedAt: new Date(Number(row.refusedAt)),
    }));
    const last = items[limit - 1];
    return { items, next: rows.length > limit && last ? JSON.stringify([last.sourceId, last.externalId ?? '']) : null };
  }

  async listRunChanges(
    runId: string,
    options: { after?: string; limit?: number } = {},
  ): Promise<KnowledgeImporterPage<KnowledgeImporterRunChangeRecord>> {
    const limit = options.limit ?? 500;
    const rows = (
      await this.#read.execute({
        sql: `SELECT * FROM "${T.changes}" WHERE runId = ? AND ord > ? ORDER BY ord LIMIT ?`,
        args: [runId, Number(options.after ?? 0), limit + 1],
      })
    ).rows;
    const page = rows.slice(0, limit);
    return {
      items: page.map(row => ({
        runId: String(row.runId),
        sourceId: String(row.sourceId),
        pageId: row.pageId === null ? null : String(row.pageId),
        change: row.change as KnowledgeImporterRunChangeRecord['change'],
        title: String(row.title),
        path: String(row.path),
      })),
      next: rows.length > limit ? String(page[page.length - 1]!.ord) : null,
    };
  }

  async readWriterGuard() {
    const row = (await this.#read.execute(`SELECT * FROM "${T.guard}" WHERE id = 1`)).rows[0];
    if (!row) throw new Error('Knowledge importer tables are not provisioned: call importers.init() first.');
    return toGuard(row);
  }
  async lockWriterGuard(_mode: 'share' | 'update') {
    return this.readWriterGuard();
  }
  async markFirstWrite() {
    return this.#transaction(async tx => {
      const result = await tx.execute({
        sql: `UPDATE "${T.guard}" SET firstWriteAt = ? WHERE id = 1 AND firstWriteAt IS NULL`,
        args: [Date.now()],
      });
      return result.rowsAffected === 1;
    });
  }
  async advanceWriterGuard(input: { activePath: string; generation: number }) {
    return this.#transaction(async tx => {
      const result = await tx.execute({
        sql: `UPDATE "${T.guard}" SET activePath = ?, generation = ?, firstWriteAt = NULL WHERE id = 1 AND generation < ?`,
        args: [input.activePath, input.generation, input.generation],
      });
      if (result.rowsAffected !== 1) {
        throw new Error(`Knowledge importer writer generation must move forward (to ${input.generation})`);
      }
      return toGuard((await tx.execute(`SELECT * FROM "${T.guard}" WHERE id = 1`)).rows[0]!);
    });
  }
}
